// A run stopped during our tool's call, over the real runner loop and the store under test (SQLite, or Postgres with
// AGENTRUN_TEST_PG_URL): the last copy of the agent's session reaches the run's log in a window of its own, and the next
// message loads that session. Where the store refuses the copy, the next message starts a new session with the
// conversation so far, and the run says so. The agent is the stand-in: no binary, no model.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acpAdapter, acpFacts, SESSION_COPY_BEHIND } from "@parcha/agentrun-harness-acp";
import { fakeEvents, fakeRecipe, scratch } from "../../run-adapters-acp/test/helpers.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { startRunner } from "../dist/runner/runner.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const count = (text, what) => text.split(what).length - 1;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `adapter`, its session's records of the agent's own store late by `at.ms`, or refused, while `at.on`. */
const through = (adapter, at) => new Proxy(adapter, { get: (of, key) => key !== "open" ? of[key] : (spec, io) => of.open(spec, { ...io, writer: new Proxy(io.writer, { get: (writer, name) => name !== "append" ? (typeof writer[name] === "function" ? writer[name].bind(writer) : writer[name]) : async (records) => {
  const copy = at.on && JSON.stringify(records).includes("acp.state");
  if (copy && at.refuse) throw new Error("the store is away");
  if (copy) await wait(at.ms);
  return writer.append(records);
} }) }) });

for (const [what, at, opens] of [
  ["a last copy that is slow to arrive is kept, and the next message loads its session", { ms: 900 }, "load"],
  ["a last copy the store refuses: the next message starts a new session with the conversation so far, and the run says so", { refuse: true }, "new"],
]) test(what, { timeout: 120_000 }, async (t) => {
  const { server, runners: [held] } = await stores({ t });
  const dir = scratch();
  const countFile = join(dir, "events.jsonl");
  const logs = [];
  let calls = 0;
  let claims = 0;
  let broken = "";
  // It ends 5 s after the stop: past the 3 s a stopped turn has, so the drive is halted with the call still open.
  const slow = { name: "slow", description: "Ends late.", inputSchema: { type: "object", properties: {} }, replay: "never", call: (_args, context) => (calls++, new Promise((_, reject) => context.signal?.addEventListener("abort", () => setTimeout(reject, 5_000, new Error("stopped"))))) };
  const createLoop = createAdapterLoop(() => {
    const script = ++claims === 1 ? [{ call: "slow" }, { say: "never" }] : Array.from({ length: 9 }, () => ({ say: "done" }));
    return {
      adapter: through(acpAdapter({ recipe: fakeRecipe(dir, { script, countFile, askMcp: false }), sessionsDir: join(dir, `sessions-${claims}`), log: (message) => logs.push(message) }), at),
      facts: acpFacts("acp-fake"), record: "loop", input: "The word is PELICAN.", gate: () => "allow",
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      session: { key: "root", label: "root", system: ["Answer."], tools: [slow], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    };
  });
  const runner = startRunner({ store: held, createLoop, name: "runner-1", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, onEvent: (event) => { if (event.type === "error") broken += `${event.message}\n`; } });
  t.after(async () => {
    await runner.close().catch(() => {});
    await release({ server });
    rmSync(dir, { recursive: true, force: true });
  });
  const soon = (check, name) => until(check, name, 45_000).catch((error) => assert.fail(`${error.message}\n${broken}${logs.join("\n")}`));
  const rests = (name, ...states) => soon(async () => { const row = await server.runs.get("run-1"); return row.runner === null && states.includes(row.state) && row; }, name);

  await queue(server, "run-1");
  await soon(() => calls === 1, "the call");
  at.on = true;
  await sendCommand(server, "run-1", { kind: "stop" });
  await rests("the run stopped", "stopped");
  at.on = false;
  const kept = logs.filter((line) => /a stopped turn did not end in time/.test(line));
  assert.deepEqual(kept, [`acp: a stopped turn did not end in time${opens === "load" ? "; its last copy was kept" : ", and its last copy was not kept"}`]);

  await server.runs.reopen("run-1", { kind: "steer", body: { text: "What was the word?" } });
  const ended = await rests("the next turn over", "ended", "failed");
  assert.equal(ended.state, "ended", `${ended.summary}\n${broken}`);
  const events = fakeEvents({ countFile });
  const asked = events.filter((e) => e.type === "prompt").map((e) => e.text.join("\n")).filter((text) => text.includes("What was the word?"));
  assert.equal(asked.length, 1, "the message is asked once");
  assert.equal(count(asked[0], "PELICAN"), opens === "load" ? 0 : 1, "a loaded session is not told the first message again, a new one once");
  const session = events.filter((e) => e.type === "new" || e.type === "load").at(-1);
  assert.equal(session.type, opens);
  if (opens === "load") assert.equal(session.steps, 1, "the loaded session holds the stopped call");
  const page = JSON.stringify(await runTimeline(server, "run-1", BACKGROUND_CONTEXT));
  assert.equal(count(page, SESSION_COPY_BEHIND), opens === "load" ? 0 : 1, "the person is told only when a new session starts");
  assert.equal(calls, 1, "the stopped call never ran again");
});
