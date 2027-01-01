// A replay-safe call whose result was cut by a lapsed lease: the model reads the call's real result after the resume,
// never "[Tool call interrupted]" in its place (tl-runners-perf hammer chaos run h5: Postgres slowed to 1.5 s a round trip,
// every renew rolled back at its deadline, the claude-agent run's lease lapsed while a read's result was on its way to the
// store, the same runner took the run back, and the run COMPLETED with the read's result missing from the model's
// context: the kernel had released the read to run again (kernel.retry), and the CLI's resume answered it interrupted).
//
// Through the real runner and each harness's conformance subject (pi, claude-agent, codex), on one store and one case
// clock. The read runs; before its result is written (the kernel's beforeResult), the store stops answering renews (a
// wrapper rejects each, as a renew transaction rolled back at its deadline does) and the case clock moves past the lease,
// so the store refuses the result's commit and the runner loses its claim. The store comes back, the same runner claims
// the run again at the next epoch and resumes it from the journal. The script's last step says the last result the model
// read: it must be the read's own.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { piAdapterSubject, closeOpenSessions as closePi } from "./conformance-pi-adapter.mjs";
import { claudeAgentSubject, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { codexSubject, closeOpenSessions as closeCodex } from "./conformance-codex.mjs";
import { askedPgUrl } from "./store-target.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { openCaseStore, suiteTools } = await import("../dist/runner/conformance/harness.js");
const { callsOf, journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { dropPostgresSchema, storeTarget } = await import("../dist/store/index.js");

after(async () => {
  await closePi();
  await closeClaude();
  await closeCodex();
});

// A lease no missed renew lets lapse on its own (the runner's own deadline never fires here): the claim is lost only to
// the store's refusal once the case clock moves past it. Renews every 150 ms, so the wrapper refuses some while stalled.
const TIMING = { leaseMs: 600_000, renewEveryMs: 150, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const RUN = "run-1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(10);
  }
}

/** `store` whose renewMany rejects while `stalled()`, as a renew whose transaction outlived its deadline is rolled back. */
function renewsStall(store, stalled) {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "renewMany") return value.bind(target);
      return (...args) =>
        stalled()
          ? Promise.reject(new Error("renew: the store's transaction was still open after 8000 ms, so it was rolled back and nothing of it was written"))
          : value.apply(target, args);
    },
  });
}

for (const subject of [piAdapterSubject, claudeAgentSubject, codexSubject]) {
  test(`${subject.name}: a replay-safe read whose result a lease lapse cut reaches the model after the resume`, { timeout: 120_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-lapse-result-"));
    const target = storeTarget(dir, {}, askedPgUrl() ?? "");
    const storeEnv = target.kind === "postgres" ? { AGENTRUN_STORE_SCHEMA: `lapse_${randomBytes(6).toString("hex")}` } : {};
    const env = { ...process.env, ...storeEnv };
    const url = target.kind === "postgres" ? target.url : "";
    const clockFile = join(dir, "store-clock-skew");
    const runOut = () => writeFileSync(clockFile, String((Number(existsSync(clockFile) ? readFileSync(clockFile, "utf8") : 0) || 0) + TIMING.leaseMs * 2));
    const server = await openCaseStore({ dataDir: dir, role: "server", url, env, clockFile });
    const store = await openCaseStore({ dataDir: dir, role: "runner", url, env, clockFile });
    let runner;
    t.after(async () => {
      await runner?.close();
      await store.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
      if (target.kind === "postgres") await dropPostgresSchema(target.url, storeEnv.AGENTRUN_STORE_SCHEMA);
    });
    await server.agents.create({ id: "agent-1", name: "Lapse" }, { id: "rev-1", kind: "agentic", body: { instructions: "Follow the script." } });
    await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" });

    const { tools, ran } = suiteTools();
    const events = [];
    let stalled = false;
    let lapsed = false;
    const hooks = {
      beforeIntent: async () => {},
      // The read ran; its result is not written yet. The store stops answering renews and the lease runs out under it.
      beforeResult: async () => {
        if (lapsed) return;
        lapsed = true;
        stalled = true;
        runOut();
      },
    };
    runner = startRunner({
      store: renewsStall(store, () => stalled),
      // Input with several keys: the rerun is bound to the intent's recorded input, read back from each CLI's own transcript.
      createLoop: subject.createLoop({ script: [{ call: "read", args: { path: "bench-5.txt", lines: 40, from: { line: 1 } } }, { sayLastResult: true }], tools, hooks }),
      name: "runner-a",
      ...TIMING,
      onEvent: (event) => {
        events.push({ at: Date.now(), ...event });
        // The store answers again once the lapsed claim is taken over (the chaos run's delay back to 0).
        if (event.type === "claimed" && event.claim.lost) stalled = false;
      },
    });
    const said = () => JSON.stringify(events);
    const row = await until(async () => {
      const now = await server.runs.get(RUN);
      return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
    }, "the run ends").catch((error) => {
      throw new Error(`${error.message}; the runner said ${said()}`);
    });

    // The lapse happened as in h5: the same runner took the run back from its own lapsed claim, at a later epoch.
    const claims = events.filter((event) => event.type === "claimed").map((event) => event.claim);
    assert.ok(claims.length >= 2 && claims.at(-1).epoch > claims[0].epoch, `the run was claimed again after the lapse: ${said()}`);
    assert.ok(claims.slice(1).some((claim) => claim.lost?.runner === "runner-a"), `taken over from the lapsed claim: ${said()}`);

    const journal = server.journal({ runId: RUN, runner: "lapse-reader", epoch: row.epoch, until: 0, from: row.state });
    const entries = await journalRecords(journal, BACKGROUND_CONTEXT);
    const calls = callsOf(entries).filter((call) => call.tool === "read");
    const last = messagesOf(entries).filter((message) => message.role === "model").at(-1)?.text;
    const history = `calls ${JSON.stringify(calls.map((call) => [call.tool, call.status]))}; the model's last words ${JSON.stringify(last)}; read ran ${ran.read}; the runner said ${said()}`;
    assert.equal(row.state, "ended", history);
    // The invariant: the read's result reaches the model, run again under the kernel's rule for a replay-safe call (its
    // result never recorded), never answered as interrupted.
    assert.equal(last, "read", `the model read the read's own result after the resume: ${history}`);
    assert.equal(ran.read, 2, `the replay-safe read ran again on the resume: ${history}`);
    // One row for the call on the run's record, its end the rerun's: never interrupted.
    assert.deepEqual(calls.map((call) => call.status), ["done"], history);
  });
}
