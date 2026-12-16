import assert from "node:assert/strict";
import { test } from "node:test";
import { grepAnswer } from "../dist/workspace/archil-grep.js";
import { archilWorkspace } from "../dist/workspace/index.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { archilCallMeter } from "../dist/archil-calls.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { heldRedactor, keepText } from "../dist/runner/redact.js";
import { RunStorage } from "../dist/store/journal/storage.js";
import { SpecHolds } from "../dist/runner/spec-holds.js";
import { bookedIn } from "../dist/paid-calls.js";
import { usageLinesOf } from "../dist/run-usage.js";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { PATH } from "./workspace-conformance.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { agent, follow, serve, toolLedger, withEnv } from "./support.mjs";

const AGENT = "acme-0123456789abcdef";
const ROOT = `agents/${AGENT}/runs/r1/work`;
const ENV = { PATH };
const execsSent = (disk) => disk.calls.filter((call) => call.op === "exec").length;

async function archilRun({ record } = {}) {
  const disk = new FakeArchilDisk();
  const paid = await toolLedger(0);
  const logged = [], entries = [];
  const append = async (entry) => { entries.push({ ...entry, id: entries.length + 1, conversationId: 1 }); };
  // Supply the old inputs as traps for a regression to the paid path.
  const meter = archilCallMeter({ env: process.env, ledger: { paid }, record: record ? record(append) : append, runId: "r1", log: (line) => logged.push(line) });
  const ws = archilWorkspace(disk, ROOT, { meter });
  const inTool = (work) => bookedIn({ call: "c1", paid }, work);
  const counted = async (quantity) => {
    await meter.drain();
    assert.deepEqual(await paid.records(), [], "no admission or settlement on the cap");
    assert.equal(paid.spentUsd(), 0);
    const { lines, total } = usageLinesOf(entries);
    assert.deepEqual(total, usageLinesOf([]).total);
    assert.deepEqual(lines.map((l) => [l.meter, l.provider, l.charged_by, l.unit, l.quantity, l.basis, l.usd, l.not_metered_calls, l.so_far_usd, l.unpriced]),
      [["tools", "archil", "archil", "call", quantity, "unpriced", 0, quantity, undefined, undefined]], "a known zero with its calls not metered, never a charge of unknown cost");
  };
  return { disk, ws, meter, inTool, logged, counted, entries };
}
const bash = (ws, script) => ws.exec(["sh", "-c", script], { env: ENV, timeoutMs: 10_000 });

test("a cap with no room allows both tool and setup calls and sees neither", async () => {
  const run = await archilRun();
  const results = await run.inTool(async () => [await bash(run.ws, "echo one"), await bash(run.ws, "exit 3")]);
  assert.deepEqual(results.map((r) => r.code), [0, 3]);
  assert.equal((await bash(run.ws, "echo cleanup")).code, 0);
  assert.equal(execsSent(run.disk), 3);
  await run.counted(3);
});

test("Archil telemetry ignores every per-call environment setting", async (t) => {
  const prefix = "AGENTRUN_COMPUTE_USD_PER_CALL_";
  withEnv(t, { [prefix + "ARCHIL"]: "1" });
  const reads = [];
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = new Proxy(original, {
    get(target, key) {
      if (String(key).startsWith(prefix)) reads.push(key);
      return target[key];
    },
  });
  const run = await archilRun();
  await run.inTool(() => bash(run.ws, "true"));
  await run.ws.grep("missing");
  assert.deepEqual(reads, []);
  await run.counted(2);
});

test("a disk grep is one call, empty or not; a local refusal and an API refusal count for nothing", async () => {
  const run = await archilRun();
  await run.ws.write("notes.txt", "alpha\nbeta\n");
  const found = await run.inTool(() => run.ws.grep("beta"));
  assert.equal(found.matches.length, 1);
  const none = await run.inTool(() => run.ws.grep("gamma"));
  assert.equal(none.matches.length, 0);
  await assert.rejects(run.inTool(() => run.ws.grep("(?<=a)b")), (error) => error.code === "REFUSED", "lookbehind is refused here, unsent");
  assert.equal(run.disk.calls.filter((call) => call.op === "grep").length, 2, "two greps reached the disk");
  // Archil itself refuses the request before starting ripgrep.
  let refusedSent = 0;
  run.disk.grep = async () => { refusedSent += 1; throw new FakeDiskError(400, "ValidationError", "mount refused"); };
  await assert.rejects(run.inTool(() => run.ws.grep("beta")), (error) => error.code === "UNAVAILABLE" && error.cause.status === 400, "the API refused the mount");
  assert.equal(refusedSent, 1, "it reached the disk");
  await run.counted(2);
});

test("a grep that ran and refused its pattern counts once", async () => {
  const run = await archilRun();
  let sent = 0;
  run.disk.grep = async (request) => {
    sent += 1;
    return grepAnswer(request, "", "rg: regex parse error\nrg-exit:2\n");
  };
  await assert.rejects(run.inTool(() => run.ws.grep("beta")), (error) => error.code === "REFUSED" && error.cause.status === 400, "ripgrep refused the pattern");
  assert.equal(sent, 1);
  await run.counted(1);
  assert.deepEqual(run.logged, []);
});

test("a setup grep whose answer cannot be parsed still counts", async () => {
  const run = await archilRun();
  run.disk.grep = async (request) => grepAnswer(request, null, "rg-exit:0");
  await assert.rejects(run.ws.grep("beta"), (error) => error.code === "UNAVAILABLE");
  await run.counted(1);
  assert.deepEqual(run.logged, []);
});

test("an exec Archil refused ran nothing and only the accepted call counts", async () => {
  const run = await archilRun();
  run.disk.noExec = true;
  await assert.rejects(run.inTool(() => bash(run.ws, "echo refused")), /not enabled|exec failed|refused/i);
  run.disk.noExec = false;
  const ok = await run.inTool(() => bash(run.ws, "echo control"));
  assert.equal(Buffer.from(ok.stdout).toString(), "control\n");
  assert.equal(execsSent(run.disk), 2);
  await run.counted(1);
});

test("an exec whose network policy Archil refused counts once: the accepted fallback with the network open", async () => {
  const run = await archilRun();
  run.disk.refuseNetwork = { status: 403, code: "network_plan_required", message: "this plan takes no network policy" };
  const result = await run.inTool(() => run.ws.exec(["echo", "open"], { env: ENV, timeoutMs: 10_000, network: "deny" }));
  assert.equal(result.code, 0);
  assert.equal(execsSent(run.disk), 2, "the refused one and the fallback");
  await run.counted(1);
});

test("an exec whose output could not be read back still counts: Archil ran it", async () => {
  const run = await archilRun();
  run.disk.getRange = async () => { throw new FakeDiskError(500, "InternalError", "the read failed"); };
  await assert.rejects(run.inTool(() => bash(run.ws, "echo lost")), /could not be read back/);
  await run.counted(1);
});

test("an exec that failed with no answer is counted, logged and sent once", async () => {
  const run = await archilRun();
  let sent = 0;
  run.disk.exec = async () => { sent += 1; throw new Error("socket hang up"); };
  await assert.rejects(run.inTool(() => bash(run.ws, "echo maybe")), /exec failed/);
  assert.equal(sent, 1, "never sent again");
  await run.counted(1);
  assert.ok(run.logged.some((l) => l.includes("archil_call_unknown")));
});

test("draining retries a lost journal acknowledgement without counting or sending the call twice", async () => {
  let first = true;
  const run = await archilRun({ record: (append) => async (entry) => {
    await append(entry);
    if (first) {
      first = false;
      throw new Error("lost acknowledgement");
    }
  } });
  assert.equal((await bash(run.ws, "echo checkout")).code, 0);
  await run.meter.drain();
  await run.counted(1);
  assert.equal(run.entries.length, 2);
  assert.equal(execsSent(run.disk), 1);
  assert.equal(run.logged.filter((l) => l.includes("archil_call_retrying")).length, 1);
  assert.equal(run.logged.filter((l) => l.includes("archil_call_unbooked")).length, 0, "the retry saved it");
});

test("opening and sweeping the workspace add no calls", async () => {
  const run = await archilRun();
  const ws = await openRunWorkspace({ mode: 2, agentId: AGENT, runId: "r1", archil: { disk: run.disk, region: "aws-us-east-1" }, redact: (text) => text, log: () => {}, meter: run.meter });
  await run.inTool(() => bash(ws.workspace, "echo hi"));
  await ws.end();
  await run.counted(1);
});

test("drain waits for a send still in flight and its journal write", async () => {
  const run = await archilRun();
  const answer = Promise.withResolvers();
  const call = run.meter.call("exec", () => answer.promise);
  const drained = run.meter.drain();
  setImmediate(() => answer.resolve("done"));
  await drained;
  assert.equal(run.entries.length, 1);
  assert.equal(await call, "done");
});

test("a kept computer's park counts checkout cleanup before release", async () => {
  const run = await archilRun({ record: (append) => async (entry) => {
    await new Promise((resolve) => setImmediate(resolve));
    await append(entry);
  } });
  const holds = new SpecHolds();
  holds.hold({
    computer: { keeps: "sandbox", park: async () => true, release: async () => {} },
    checkout: { end: () => bash(run.ws, "echo cleanup") },
    ws: { drain: run.meter.drain, end: async () => {} },
  });
  assert.deepEqual(await holds.release({ parked: "approval" }), { kind: "kept" });
  assert.equal(execsSent(run.disk), 1);
  assert.equal(usageLinesOf(run.entries).lines.find((l) => l.provider === "archil")?.quantity, 1);
});

test("the held Archil capability drains a delayed write before final usage", async (t) => {
  const disk = new FakeArchilDisk();
  const side = heldFor({ store: {}, env: {} }, {
    claim: { runId: "r1", epoch: 1 }, run: { agentId: AGENT }, launch: {}, revision: { body: {} }, claimed: {},
    archil: { admit() {}, claim: Promise.resolve({ disk, region: "aws-us-east-1" }) },
  }, heldRedactor(keepText), () => {});
  t.after(() => side.release());
  const entries = [];
  const write = Promise.withResolvers();
  const held = await side.held.archil(async (entry) => {
    await write.promise;
    entries.push({ ...entry, id: 1, conversationId: 1 });
  });
  await bash(held.workspace, "echo setup");
  setImmediate(write.resolve);
  await held.drain();
  assert.equal(usageLinesOf(entries).lines.find((l) => l.provider === "archil")?.quantity, 1);
});

async function setupRun(t, options, commands = ["echo setup"]) {
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const makeDisk = ({ disk: id }) => Object.assign(disk, { id });
  withEnv(t, { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: crypto.randomUUID() });
  const { api } = await serve(t, {
    archil: { makeDisk, control }, archilControl: { ...control, makeDisk },
    ...options,
    computerForClaim: async (_launch, _store, deps) => {
      for (const command of commands) await bash(deps.workspace, command);
      return { release: async () => {} };
    },
  });
  const saved = await api("POST", "/agents", agent("count-setup", { tools: [] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await api("POST", "/agents/count-setup/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const path = `/runs/${run.body.run_id}`;
  await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", path)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(execsSent(disk), commands.length);
  const usage = await api("GET", path + "/usage");
  assert.equal(usage.status, 200);
  const calls = usage.body.lines.filter((line) => line.charged_by === "archil");
  return { view, usage: usage.body, calls };
}

for (const held of [false, true]) test(`the ended run's usage counts a setup exec once (${held ? "held" : "in process"})`, async (t) => {
  const { view, usage, calls } = await setupRun(t, held ? { childRuns: {} } : {});
  assert.deepEqual({ billable: calls[0]?.billable, infra_usd: usage.infra_usd }, { billable: true, infra_usd: 0 });
  assert.deepEqual(calls.map((l) => [l.meter, l.unit, l.quantity, l.basis, l.usd, l.not_metered_calls, l.absorbed, l.held_usd]),
    [["tools", "call", 1, "unpriced", 0, 1, undefined, undefined]]);
  assert.equal(view.cost.tools_usd, 0);
  assert.equal(usage.total.usd, view.cost.usd);
});

test("a failed Archil count write costs only that count and retries once at drain", async (t) => {
  const logged = [], refs = [];
  const commit = RunStorage.prototype.commit;
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    const count = batches.flat().find((w) => w.type === "entry" && w.value.kind === "agentrun.archil_call");
    if (count) {
      refs.push(count.value.data.ref);
      if (count.value.data.ref === refs[0]) throw new Error("count unavailable");
    }
    return commit.call(this, batches, ...rest);
  });
  const { calls } = await setupRun(t, { childRuns: { log: (line) => logged.push(line) } }, ["echo first", "echo second"]);
  assert.equal(refs.length, 3);
  assert.notEqual(refs[0], refs[1]);
  assert.equal(refs[2], refs[0]);
  assert.equal(logged.filter((line) => line.includes("archil_call_retrying")).length, 1);
  assert.equal(logged.filter((line) => line.includes("archil_call_unbooked")).length, 1, "a count lost for good is said once");
  assert.deepEqual(calls.map((line) => line.quantity), [1]);
});
