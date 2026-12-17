import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { usageOperator } from "../dist/agent-delete.js";
import { runFolder } from "../dist/workspace/paths.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
import { answered, serve, withEnv } from "./support.mjs";

const id = "example-run";
const scope = { source: "example", kind: "session", id: "opaque", version: "1" };
const body = { input: {}, title: "Example", place: { mode: "runner" }, host_scope: scope, features: { live_usage_v1: true } };
const day = 86_400_000;

async function end(store) {
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", summary: "Finished.", costUsd: 0 });
  return store.runs.get(id);
}

test("the operator list finds missing time observations after one day, without authorizing cleanup", async t => {
  const { store, clock } = await storeOn(t);
  const run = await end(store);
  const usage = store.usageSnapshots;
  clock.now = run.endedAt + day - 1;
  assert.deepEqual((await usage.driftPage("")).items, []);
  clock.now++;
  const { items: [item] } = await usage.driftPage("");
  assert.equal(item.runId, id);
  assert.deepEqual(item.gaps.map(g => g.source), ["journal", "tools", "gateway", "compute_time", "browser_time"]);
  assert.equal(item.endedAt, run.endedAt);
  assert.equal(item.epoch, run.epoch);
  assert.equal(item.sequence, 0);
  assert.equal(item.turnId, (await usage.head(id)).turnId);
  assert.deepEqual(item.hostScope, scope);
  await assert.rejects(usage.checkPurge([id]), /Usage is not final/);
  assert.ok(await store.runs.launch(id));
});

const path = "/runs/" + id;
const approve = ({ digest }) => ({ digest, operator: "ops-1", acknowledgement: "ack-1",
  evidence: "receipt-1", custody: "transferred" });

async function setup(t, acknowledge = approve, at = undefined) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const server = await serve(t, { runner: false, log() {}, usageOperator: { acknowledge }, agentDeleteAt: at });
  const { store, api, usageOperator: operator } = server;
  const row = await end(store);
  const usage = store.usageSnapshots;
  const { turnId } = await usage.head(id);
  async function sample(source, lines = [], complete = true, unmatched = []) {
    const revision = (await usage.head(id)).sequence + 1;
    const sample = { runId: id, turnId, claimEpoch: row.epoch, observedThrough: new Date().toISOString(),
      revision, complete, source, lines };
    return source.endsWith("_time") ? usage.recordTimeSample(sample) : usage.recordSource({ ...sample, unmatched });
  }
  const browser = providerMicros => sample("browser_time", [{ sourceLineId: "lost-create", turnId, provider: "example",
    unit: "second", attempt: 1, billable: false, absorbed: "create_race", providerMicros,
    quantity: providerMicros === null ? null : "15", basis: providerMicros === null ? "unpriced" : "reported" }], providerMicros !== null);
  const journal = () => sample("journal", [{ sourceLineId: "priced", turnId, meter: "tools", provider: "example",
    model: null, charged_by: "example", unit: "call", quantity: "1", basis: "reported", billable: true, attempt: 1, providerMicros: 12000 }]);
  for (const source of ["tools", "gateway", "compute_time"]) assert.equal(await sample(source), "stored");
  assert.equal(await browser(null), "stored");
  assert.equal(await journal(), "stored");
  const read = async () => (await answered(api("GET", path + "/usage/live"), 200)).body;
  return { ...server, operator, read, row, sample, browser, journal, turnId };
}

test("an operator records missing browser duration once and the tombstone keeps the measured charge", async t => {
  const calls = [];
  const { api, operator, read, store, turnId } = await setup(t, item => { calls.push(item); return approve(item); });
  await answered(api("DELETE", path), 409);
  const item = await operator.inspect(id);
  assert.equal(item.gaps.length, 1);
  assert.equal(item.gaps[0].reason, "create_race");
  assert.equal(item.gaps[0].providerMicros, null);
  assert.equal(item.gaps[0].turnId, turnId);
  assert.equal(item.gaps[0].source, "browser_time");
  assert.equal((await read()).final, false);
  const audit = await operator.purge(id, item.digest);
  assert.deepEqual(audit.approval, approve(item));
  assert.deepEqual(audit.item, item);
  assert.ok(audit.recordedAt <= (await store.runs.get(id)).purgedAt);
  assert.deepEqual(await operator.purge(id, item.digest), audit);
  assert.deepEqual(calls, [item]);
  assert.deepEqual(await operator.audit(id, item.digest), audit);
  const after = await read();
  assert.ok(after.purged_at);
  assert.equal(after.final, false);
  assert.equal(after.lines.find(l => l.meter === "browser_time").provider_micros, null);
  assert.equal(after.lines.find(l => l.meter === "tools").provider_micros, 12000);
});

test("a late vendor duration during acknowledgement invalidates the approval and permits ordinary purge", async t => {
  const service = await setup(t, async item => {
    assert.equal(await service.browser(7400), "stored");
    await service.journal();
    return approve(item);
  });
  const { operator, store, read, api } = service;
  const { digest } = await operator.inspect(id);
  await assert.rejects(operator.purge(id, digest), /evidence changed/);
  assert.equal(await operator.audit(id, digest), undefined);
  assert.ok(await store.runs.launch(id));
  const priced = await read();
  assert.equal(priced.final, true);
  assert.equal(priced.lines.find(l => l.meter === "browser_time").provider_micros, 7400);
  assert.equal(await operator.inspect(id), undefined);
  await answered(api("DELETE", path), 204);
});

test("a price committed after recording drift still wins the tombstone lock", async t => {
  const service = await setup(t, approve, async step => {
    if (step === "run_forgotten") assert.equal(await service.browser(2500), "stored");
  });
  const { operator, store, read } = service;
  const folder = runFolder(service.data, "agent-1", id);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "result.txt");
  await writeFile(file, "saved");
  const { digest } = await operator.inspect(id);
  await assert.rejects(operator.purge(id, digest), /evidence changed/);
  assert.equal((await operator.audit(id, digest)).purgedAt, undefined);
  assert.equal((await store.runs.get(id)).purgedAt, null);
  assert.equal((await read()).lines.find(l => l.meter === "browser_time").provider_micros, 2500);
  assert.equal((await store.runs.get(id)).summary, "Finished.");
  assert.equal(await readFile(file, "utf8"), "saved");
  await assert.rejects(operator.purge(id, digest), /evidence changed/);
});

test("an acknowledgement cannot purge a reopened run", async t => {
  const { operator, store } = await setup(t, async item => {
    await store.runs.reopen(id, { kind: "steer", body: { text: "Continue." } });
    return approve(item);
  });
  const { digest } = await operator.inspect(id);
  await assert.rejects(operator.purge(id, digest), /evidence changed/);
  assert.equal(await operator.audit(id, digest), undefined);
  assert.equal((await store.runs.get(id)).state, "running");
});

test("denied, mismatched and incomplete acknowledgements leave the journal and files alone", async t => {
  const steps = [];
  let response;
  const { operator, store, api } = await setup(t, () => {
    if (!response) throw new Error("Operator refused");
    return response;
  }, step => steps.push(step));
  const item = await operator.inspect(id);
  await assert.rejects(operator.purge(id, item.digest), /Operator refused/);
  for (const patch of [{ custody: undefined }, { acknowledgement: "" }, { digest: "wrong" }, { operator: null }, { evidence: "" }]) {
    response = { ...approve(item), ...patch };
    await assert.rejects(operator.purge(id, item.digest), /Incomplete usage acknowledgement/);
  }
  assert.deepEqual(steps, []);
  assert.equal(await operator.audit(id, item.digest), undefined);
  assert.ok(await store.runs.launch(id));
  await answered(api("DELETE", path), 409);
});

test("a failed cleanup reuses its durable acknowledgement and cannot replace evidence", async t => {
  let calls = 0, interrupted = false;
  const { operator, store, api } = await setup(t, item => { calls++; return approve(item); }, step => {
    if (step === "run_forgotten" && !interrupted) {
      interrupted = true;
      throw new Error("Interrupted");
    }
  });
  const item = await operator.inspect(id);
  await assert.rejects(operator.purge(id, item.digest), /Interrupted/);
  const audit = await operator.audit(id, item.digest);
  assert.equal(audit.purgedAt, undefined);
  await answered(api("DELETE", path), 409);
  await assert.rejects(store.usageSnapshots.recordDrift(id, item.digest, { ...approve(item), evidence: "other" }), /Conflicting/);
  const [one, two] = await Promise.all([operator.purge(id, item.digest), operator.purge(id, item.digest)]);
  assert.deepEqual(one, two);
  assert.deepEqual(one, { ...audit, purgedAt: (await store.runs.get(id)).purgedAt });
  assert.equal(calls, 1);
});

test("a partial observation after an empty sample retains the browser gap and an uncertain hold separately", async t => {
  const { sample, browser, operator, turnId } = await setup(t);
  await sample("browser_time");
  await browser(null);
  await sample("tools", [], true, [{ turnId, callId: "pending", meter: "tools", provider: "example",
    charged_by: "example", reservedProviderMicros: 192000 }]);
  const item = await operator.inspect(id);
  const receipt = await operator.purge(id, item.digest);
  const [hold, race] = receipt.item.gaps;
  assert.equal(hold.reason, "unmatched");
  assert.equal(hold.heldMicros, 192000);
  assert.equal(race.reason, "create_race");
  assert.equal(race.providerMicros, null);
  assert.ok(race.lineHash);
});

test("if audit storage fails, even the first cleanup step is withheld", async t => {
  const steps = [];
  const { operator, store, data, api } = await setup(t, approve, step => steps.push(step));
  const db = await raw(PG_URL ? "pg:" + process.env.AGENTRUN_STORE_SCHEMA : data + "/store.sqlite");
  t.after(() => db.close());
  if (db.kind === "postgres") {
    await db.exec(`CREATE FUNCTION reject_record() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
      CREATE TRIGGER reject_record BEFORE INSERT ON settings
      FOR EACH ROW WHEN (NEW.key LIKE 'usage-drift.%') EXECUTE FUNCTION reject_record()`);
  } else {
    await db.exec(`CREATE TRIGGER reject_record BEFORE INSERT ON settings WHEN NEW.key LIKE 'usage-drift.%'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  }
  const item = await operator.inspect(id);
  await assert.rejects(operator.purge(id, item.digest), /audit unavailable/);
  assert.deepEqual(steps, []);
  assert.ok(await store.runs.launch(id));
  assert.equal((await store.runs.get(id)).purgedAt, null);
  assert.equal(await operator.audit(id, item.digest), undefined);
  await answered(api("DELETE", path), 409);
});

test("operator approval never covers descendants or implicitly authorizes a bulk delete", async t => {
  const { store, api, operator } = await setup(t, () => assert.fail("must not ask the host"));
  await store.runs.create({ id: "copy", agentId: "agent-1", revisionId: "rev-1" },
    { body: { ...body, replay: { of: id, workflow: "flow", digest: "copy" } } });
  const claim = await store.claim("copy", "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended" });
  const { digest } = await operator.inspect(id);
  await assert.rejects(operator.purge(id, digest), /copy/);
  await store.agents.archive("agent-1", true);
  await answered(api("DELETE", "/agents/agent-1"), 409);
  assert.ok(await store.runs.launch(id));
  assert.ok(await store.runs.launch("copy"));
  assert.equal(await operator.audit(id, digest), undefined);
});

test("a partial observation keeps the bill for a newly priced line beside a gap", async t => {
  const { sample, operator, read, turnId } = await setup(t);
  const line = (sourceLineId, providerMicros) => ({ sourceLineId, turnId, provider: "example",
    unit: "second", attempt: 1, billable: true, providerMicros,
    quantity: providerMicros === null ? null : "5", basis: providerMicros === null ? "unpriced" : "reported" });
  await sample("browser_time", [line("prior", 500), line("late", null)], false);
  await sample("browser_time", [line("late", 7500), line("missing", null)], false);
  const item = await operator.inspect(id);
  await operator.purge(id, item.digest);
  const bill = await read();
  assert.equal(bill.final, false);
  const lines = bill.lines.filter(l => l.meter === "browser_time" && l.billable);
  assert.deepEqual(lines.map(l => l.provider_micros).sort(), [500, 7500, null]);
});

test("a computer released after acknowledgement invalidates the cut before its measurement lands", async t => {
  const service = await setup(t, approve, async step => {
    if (step !== "run_forgotten") return;
    // Pause the observer after the close and its retry marker commit.
    const head = t.mock.method(usage, "head", async () => undefined);
    try { await store.computerIntervals.ended("sample", "box", Date.now()); }
    finally { head.mock.restore(); }
    assert.ok(await usage.pendingTime(id, "compute_time"));
  });
  const { store, operator, turnId, sample } = service;
  const usage = store.usageSnapshots;
  await store.computerIntervals.opened({ runId: id, provider: "sample", providerId: "box", kind: "sandbox",
    startedAt: Date.now() - 5000, endedAt: null, cpus: 2, memoryMb: 1024, gpuType: null, gpuCount: 0, diskGb: null, bookedMs: 0 });
  await sample("compute_time", [{ sourceLineId: "box", turnId, provider: "sample", resource: "vcpu",
    unit: "vcpu_second", attempt: 1, billable: true, providerMicros: 100, quantity: "2", basis: "estimate", openComputers: 1 }]);
  const item = await operator.inspect(id);
  assert.ok(item.gaps.some(g => g.reason === "open"));
  await assert.rejects(operator.purge(id, item.digest), /evidence changed/);
  assert.equal((await store.runs.get(id)).purgedAt, null);
  assert.ok(await usage.pendingTime(id, "compute_time"));
  assert.notEqual((await operator.inspect(id)).digest, item.digest);
});

test("a refused tombstone reports its storage error and preserves the run", async t => {
  const { operator, store, data } = await setup(t);
  const db = await raw(PG_URL ? "pg:" + process.env.AGENTRUN_STORE_SCHEMA : data + "/store.sqlite");
  t.after(() => db.close());
  if (db.kind === "postgres") {
    await db.exec(`CREATE FUNCTION deny_purge() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'tombstone unavailable'; END $$;
      CREATE TRIGGER deny_purge BEFORE UPDATE OF purged_at ON runs FOR EACH ROW EXECUTE FUNCTION deny_purge()`);
  } else {
    await db.exec(`CREATE TRIGGER deny_purge BEFORE UPDATE OF purged_at ON runs
      BEGIN SELECT RAISE(ABORT, 'tombstone unavailable'); END`);
  }
  const folder = runFolder(data, "agent-1", id);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "result.txt");
  await writeFile(file, "saved");
  const item = await operator.inspect(id);
  await assert.rejects(operator.purge(id, item.digest), /tombstone unavailable/);
  assert.equal((await store.runs.get(id)).purgedAt, null);
  assert.equal((await operator.audit(id, item.digest)).purgedAt, undefined);
  assert.equal(await readFile(file, "utf8"), "saved");
});

test("a lost tombstone response leaves file cleanup retryable without another acknowledgement", async t => {
  let calls = 0;
  const acknowledge = item => { calls++; return approve(item); };
  const { operator, store, data } = await setup(t, acknowledge);
  const folder = runFolder(data, "agent-1", id);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "result.txt");
  await writeFile(file, "saved");
  const { digest } = await operator.inspect(id);
  // Lose the reply on a separate handle. The server that retries has
  // only the persisted tombstone and cleanup record.
  const first = usageOperator({ store, madeFrom: async () => [], kept: async () => ({}),
    forgetRun: assert.fail, forgetCopies: assert.fail }, { acknowledge }, (_, work) => work());
  const purge = store.runs.purge;
  const lost = t.mock.method(store.runs, "purge", async (...args) => {
    await purge(...args);
    throw new Error("Lost response");
  });
  await assert.rejects(first.purge(id, digest), /Lost response/);
  lost.mock.restore();
  const audit = await operator.audit(id, digest);
  assert.ok(audit.purgedAt);
  assert.equal(await readFile(file, "utf8"), "saved");
  assert.deepEqual(await operator.purge(id, digest), audit);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal(calls, 1);
});
