// A machine's stop that ends an agent's program under a run in a process of its own (run-child.ts), whose runner is in
// another: the run's process asks that runner whether it closes (LoopDeps.closesUnder over its channel). Closing, the run
// is handed back and the next runner ends it; going on, the run fails as it did. The agent is the ACP package's fake.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { agent, follow, scratch, serve } from "./support.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { launchBody } = await import("../dist/run-launch.js");
const TABLE = fileURLToPath(new URL("./fixtures/faux-acp-stopped.mjs", import.meta.url));
const skip = process.platform === "linux" ? false : "reads /proc (Linux)";

/** The fake agents that run on `data`: their config is in the run's own folder. */
const agentsOn = (data) => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return args.some((arg) => arg.startsWith(data) && arg.endsWith("fake-agent.json"));
  } catch { return false; }
}).map(Number);

const readsIn = (rows) => rows.filter((row) => row.kind === "tool_result").length;

async function working(t, extra = {}) {
  const data = join(await scratch(t), "agents");
  const lines = [];
  const options = { data, harnessTable: TABLE, childRuns: { log: (line) => void lines.push(line) } };
  const first = await serve(t, { ...options, ...extra });
  const made = await first.api("POST", "/agents", agent("stopped", { harness: "goose", tools: ["read"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await first.api("POST", "/agents/stopped/runs", { input: { content: "Work." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(first.api, run.body.run_id, ["working", "completed", "failed"], { deadlineMs: 60_000, done: (rows, page) => page.status !== "working" || readsIn(rows) === 1 });
  assert.equal(last.status, "working", `${JSON.stringify(last).slice(0, 600)}\n${lines.join("\n")}`);
  const agents = agentsOn(data);
  assert.ok(agents.length > 0, "the agent's program is found");
  const end = () => { for (const pid of agents) process.kill(pid, "SIGTERM"); };
  return { first, options, runId: run.body.run_id, end, lines };
}

for (const drainMs of [0, 30_000]) {
  const when = drainMs ? "before the loop is stopped" : "as its runner closes";
  test(`the agent's program ended ${when}: the run is handed back and the next runner ends it, its call made once`, { skip, timeout: 180_000 }, async (t) => {
    const events = [];
    const { first, options, runId, end, lines } = await working(t, { runnerTiming: { drainMs }, onEvent: e => events.push(e) });
    const closing = first.closeRunner();
    end();
    await closing;
    const row = await first.store.runs.get(runId);
    assert.deepEqual([row.state, row.runner], ["running", null], `${row.summary}\n${lines.join("\n")}`);
    assert.deepEqual((await first.store.runAttempts.forRun(runId)).map((one) => one.cut), ["drain"]);
    if (drainMs) {
      // The CLI asked its host while the drain was still open. No loop remained for the shutdown to stop.
      assert.deepEqual(events.filter(e => e.type === "drained").map(e => e.left), [0]);
      assert.ok(events.findIndex(e => e.type === "handed-back" && e.cause === "drain") >= 0);
    }
    await first.stop();
    const second = await serve(t, options);
    const { last, rows } = await follow(second.api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
    assert.equal(last.status, "completed", JSON.stringify(last).slice(0, 600));
    assert.equal(readsIn(rows), 1);
    assert.deepEqual((await second.store.runAttempts.forRun(runId)).map(a => [a.turn, a.attempt, a.cause, a.cut]),
      [[1, 1, null, "drain"], [1, 2, "drain", null]]);
  });
}

test("(control) the same end while its runner goes on fails the run", { skip, timeout: 120_000 }, async (t) => {
  const { first, runId, end } = await working(t);
  end();
  const { last } = await follow(first.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "failed", JSON.stringify(last).slice(0, 600));
});

test("a run's process hears its runner's answer to whether it closes: yes, no, and none known as no", { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi", maxCostUsd: 4 }) });
  const claim = await store.claim("run-1", "runner-1", { leaseMs: 60_000 });
  const lines = [];
  const asks = `
    import { Socket } from "node:net";
    import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
    const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
    channel.expose("loop", async (method) => {
      if (method !== "start") return;
      for (let i = 0; i < 3; i++) channel.post("runner", "log", ["heard " + await channel.call("runner", "closesUnder", [])]);
      return { state: "interrupted" };
    });
  `;
  const answers = [true, false, undefined];
  const loop = childLoops({ deps: { store, data, sealKey: randomBytes(32), env: {} }, isolation: { kind: "process", why: "a test's runner" }, log: (line) => lines.push(line), argv: [process.execPath, "--input-type=module", "-e", asks] })({
    signal: t.signal, journal: (one) => store.journal(one), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text), closesUnder: async () => answers.shift(),
  });
  await loop.start(claim);
  assert.deepEqual(lines.flatMap((line) => /heard (.*)$/.exec(line)?.[1] ?? []), ["true", "false", "false"]);
});
