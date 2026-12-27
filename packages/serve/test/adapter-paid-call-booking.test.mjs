// A paid tool call on the adapter loop books as main books it (paid-calls.ts paidRequest): held at its price before it is
// sent and settled at what it charged, on the run's one ledger, the runner records of its journal sessions, so the run's
// next paid request (and any later claim, which reads the same records) is asked with it. Parallel's fast search, $0.001,
// is charged on a 2xx and not on a 4xx other than a 408, as main books it.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { paidRequest } = await import("../dist/paid-calls.js");
const { billedStatus, parallelSearchFee } = await import("@parcha/agentrun-web/server");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** A run whose one host tool makes one paid Parallel search answered `status`, then answers: the spend each of its model
 *  requests was asked with (the scripted model costs nothing, so a request after the call is asked with the call's). */
async function paidRun(t, status) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-paid-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Paid" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const answers = [];
  const search = {
    name: "search",
    replaySafe: false,
    run: async () => {
      try {
        await paidRequest(parallelSearchFee(10), async () => ({ billed: billedStatus(status) }));
        answers.push(status);
        return `searched (${status})`;
      } catch (error) {
        answers.push(String(error?.message ?? error));
        throw error;
      }
    },
  };
  const asked = [];
  const spec = piAdapterSpec({ script: [{ call: "search" }, { say: "done" }], tools: { search }, hooks: quiet });
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap: { capUsd: () => undefined, modelOf: () => undefined, judged: (request) => void asked.push(request.spentUsd) } }), { restartLimit: MAX_RESTARTS });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = await server.runs.get("run-1");
    if (row.state === "ended" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}; asked ${JSON.stringify(asked)}; the call ${JSON.stringify(answers)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { asked, answers, requests: await paidRequestsOf(store) };
}

/** Each paid runner.request in run-1's records (its model "paid:<name>"), every session read. */
const paidRequestsOf = async (store) => (await recordsOf(store)).filter((record) => record.kind === "runner.request" && String(record.data?.model ?? "").startsWith("paid:")).map((record) => record.data);

/** Every record of run-1's sessions. */
async function recordsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const out = [];
    for (const key of await sessions.keys()) {
      out.push(...(await sessions.read(key)));
    }
    return out;
  } finally {
    await harness.close(ctx);
  }
}

test("a paid web_search's runner.request names who charges for it (charged_by: parallel), beside its call", async (t) => {
  const { requests } = await paidRun(t, 200);
  assert.equal(requests.length, 1, `one paid request: ${JSON.stringify(requests)}`);
  assert.equal(requests[0].charged_by, "parallel", `its provider, as main's charge row names it: ${JSON.stringify(requests[0])}`);
  assert.ok(typeof requests[0].call === "string" && requests[0].call !== "", "and the call it was booked under");
});

test("a paid monid endpoint's call is admitted on the run's ledger under its own name, naming monid as who charges for it", async () => {
  const { mkdtempSync: scratch } = await import("node:fs");
  const { monidForClaim } = await import("../dist/runner/monid-run.js");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const { localWorkspace } = await import("../dist/workspace/index.js");
  const { KEY } = await import("./fixtures/faux-monid.mjs");
  const env = { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_MONID: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname, MONID_API_KEY: KEY };
  const work = scratch(join(process.env.TMPDIR ?? tmpdir(), "agentrun-monid-charged-by-"));
  const admitted = [];
  const paid = { admit: async (request) => void admitted.push(request), settle: async () => undefined };
  const pin = { "monid:faux/person/enrich": { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
  const { tools: [tool] } = monidForClaim(pin, env, () => localWorkspace(work));
  try {
    await bookedIn({ call: "call-1", paid }, () => tool.call({ body: { name: "Ada" } }, { callId: "call-1", signal: new AbortController().signal, attempt: 0 }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  assert.equal(admitted.length, 1, `one paid step: ${JSON.stringify(admitted)}`);
  assert.equal(admitted[0].chargedBy, "monid", `monid charges for it, as main's charge row names it: ${JSON.stringify(admitted[0])}`);
  assert.deepEqual([admitted[0].name, admitted[0].holdUsd], ["monid:faux/person/enrich", 0.003], `under its own name, held at its pinned price: ${JSON.stringify(admitted[0])}`);
});

test("a paid call on the adapter loop answered 200 is charged its price on the run's one ledger: the next request is asked with $0.001", async (t) => {
  const { asked, answers } = await paidRun(t, 200);
  assert.ok(asked.length >= 2, `asked before the call and after it: ${JSON.stringify(asked)}; the call ${JSON.stringify(answers)}`);
  assert.ok(Math.abs(asked.at(-1) - 0.001) < 1e-12, `the request after the paid call is asked with its $0.001: ${JSON.stringify(asked)}; the call ${JSON.stringify(answers)}`);
});

test("a paid call answered 400 (Parallel refused it, unbilled) is settled at $0, never left at its hold: the next request is asked with $0", async (t) => {
  const { asked, answers } = await paidRun(t, 400);
  assert.deepEqual(answers, [400], "the request was sent and answered 400");
  assert.ok(asked.length >= 2 && typeof asked.at(-1) === "number" && Math.abs(asked.at(-1)) < 1e-12, `the request after it is asked with $0 (a known spend), its hold let go by its settle: ${JSON.stringify(asked)}`);
});

const SCRIPT = { call: "codemode", args: { script: "return await tools.tool({});" } };
for (const [what, script, reads, told] of [
  ["search the model called", { call: "tool" }, true, "It has no result. Call it again if you still need it."],
  ["search a script called", SCRIPT, true, "A call it had started may have taken effect: check before you run it again."],
  ["tool that acts", { call: "tool" }, false, "may have ended with some or all of it done"],
  ["tool that acts, which a script called", SCRIPT, false, "A call it had started may have taken effect: check before you run it again."],
]) {
  test(`pi: a paid ${what}, cut by its runner's stop: sent once over both runners, booked once, and the model told what it can know`, { timeout: 60_000 }, async (t) => {
    const opened = await stores({ runners: 2 });
    await queue(opened.server, "run-1");
    const requests = [];
    let sent = 0;
    let started = () => {};
    const running = new Promise((resolve) => (started = resolve));
    const tools = { tool: { name: "tool", replaySafe: reads, ask: false, run: async () => "" } };
    const spec = piAdapterSpec({ script: [script, { say: "done" }], tools, hooks: quiet }, { requests });
    const createLoop = createAdapterLoop(async (claim, run) => {
      const made = await spec(claim, run);
      const [tool] = made.session.tools;
      const call = async (_args, { signal }) => {
        await paidRequest(parallelSearchFee(10), async () => {
          if (++sent > 1) return { billed: true };
          started();
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        });
        return { text: "found" };
      };
      const beforeRelease = [async () => void (await new Promise((resolve) => setTimeout(resolve, 400)))];
      return { ...made, session: { ...made.session, tools: [{ ...tool, call }] }, lifecycle: { beforeRelease } };
    });
    const timing = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
    const first = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...timing });
    t.after(() => first.close().catch(() => {}));
    await running;
    await first.close();
    const second = startRunner({ store: opened.runners[1], createLoop, name: "runner-b", ...timing });
    t.after(() => second.close().catch(() => {}));
    await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the run ends well", 15_000);
    await second.close();
    assert.equal(sent, 1);
    const read = JSON.stringify(requests.at(-1).messages.at(-1));
    assert.ok(read.includes(told), read);
    assert.equal((await paidRequestsOf(opened.runners[1])).length, 1);
    const booked = (await recordsOf(opened.runners[1])).filter((record) => record.kind === "runner.turn").map(({ data }) => data.usd ?? data.bookedUsd);
    assert.deepEqual(booked.filter((usd) => usd > 0), [0.001], "its price, once: the model's own requests are free here");
  });
}

for (const [language, script] of [
  ["javascript", "await tools.tool({});\nreturn await tools.tool({});"],
  ["python", "await tools.tool({})\nreturn await tools.tool({})"],
]) {
  test(`pi: two paid searches a ${language} script called, its host killed during the second: each is sent once and booked once`, { skip: process.platform !== "linux" && "a jail is Linux's", timeout: 60_000 }, async (t) => {
    const was = { mode: process.env.AGENTRUN_SCRIPT_JAIL, path: process.env.AGENTRUN_SCRIPT_JAIL_PATH };
    Object.assign(process.env, { AGENTRUN_SCRIPT_JAIL: "required", AGENTRUN_SCRIPT_JAIL_PATH: await scriptJailPath(t) });
    t.after(() => {
      for (const [name, value] of [["AGENTRUN_SCRIPT_JAIL", was.mode], ["AGENTRUN_SCRIPT_JAIL_PATH", was.path]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const opened = await stores({ runners: 1 });
    await queue(opened.server, "run-1");
    const requests = [];
    let sent = 0;
    const hosts = () => readdirSync(`/proc/${process.pid}/task`)
      .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
      .filter((pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("/script-host.js"));
    const tools = { tool: { name: "tool", replaySafe: false, ask: false, run: async () => "" } };
    const spec = piAdapterSpec({ script: [{ call: "codemode", args: { script, language } }, { say: "done" }], tools, hooks: quiet }, { requests });
    const createLoop = createAdapterLoop(async (claim, run) => {
      const made = await spec(claim, run);
      const [tool] = made.session.tools;
      const call = async () => {
        await paidRequest(parallelSearchFee(10), async () => {
          if (++sent === 2) {
            const pids = hosts();
            assert.equal(pids.length, 1, "the script's host");
            process.kill(Number(pids[0]), "SIGKILL");
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          return { billed: true };
        });
        return { text: "found" };
      };
      return { ...made, session: { ...made.session, tools: [{ ...tool, call }] } };
    });
    const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
    t.after(() => runner.close().catch(() => {}));
    await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the run ends well", 30_000);
    await runner.close();
    assert.equal(sent, 2);
    assert.equal((await paidRequestsOf(opened.runners[0])).length, 2);
    const records = await recordsOf(opened.runners[0]);
    const booked = records.filter((record) => record.kind === "runner.turn").map(({ data }) => data.usd ?? data.bookedUsd);
    assert.ok(Math.abs(booked.reduce((sum, usd) => sum + (usd ?? 0), 0) - 0.002) < 1e-12, `each price once: ${JSON.stringify(booked)}`);
    assert.match(JSON.stringify(requests), /The script ended before its own end .*1\. tool completed: .*2\. tool completed: /);
  });
}
