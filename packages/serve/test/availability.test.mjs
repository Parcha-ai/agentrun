import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { memoryWalks } from "./computers-held-fixture.mjs";
import "./support.mjs";

const { heldComputersRoute } = await import("../dist/computers-held.js");
const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
const gpu = (type, count = 1) => ({ type, count });
const row = (type, regions = ["west"], count = 1) => ({
  type: "sku-" + type, gpu: gpu(type, count), cpus: 26, memory_gb: 225, arch: "amd64",
  regions_with_capacity: regions, usd_per_hour: 2.01,
});
const failure = "Capacity check failed. Availability unknown.";
const timeout = "Capacity check timed out. Availability unknown.";

function setup(reads, blocked = [], registry = PROVIDERS) {
  const ids = Object.keys(reads);
  const calls = [], runs = [], walks = memoryWalks();
  const deps = {
    providers: async () => registry.filter((entry) => ids.includes(entry.id)),
    ready: async ({ provider }) => blocked.includes(provider) ? { refused: "disabled here" } : { ok: true },
    capacityProvider: async (provider) => {
      calls.push(provider);
      return { available: reads[provider] };
    },
    walks, runnerEnds: async () => ({}), intervals: async () => [], table: [], now: () => new Date(), runOwner: async () => undefined, runOver: async () => false,
  };
  const call = async ({ method, path, body }) => {
    if (path === "/computers") return answer(200, { kinds: [{ kind: "sandbox", providers: ids.map((id) => ({ id, ready: true })) }] });
    assert.equal(method + " " + path, "POST /runs");
    runs.push(body);
    return answer(202, { run_id: body.run_id });
  };
  const list = async (query = {}) => (await heldComputersRoute("listComputerProviders", call, deps, { query: new URLSearchParams({ kind: "sandbox", ...query }) })).body;
  const start = (provider = "auto", order = [gpu("H100"), gpu("A10")]) => heldComputersRoute("startHeldComputer", call, deps,
    { query: new URLSearchParams(), body: { kind: "sandbox", provider, wait: false, needs: { gpu: order } } });
  return { list, start, calls, runs, walks, deps };
}

test("ordinary discovery stays local, live checks only eligible providers, declared picks make no stock claim", async () => {
  const f = setup({ lambda: async () => [row("H100")], daytona: assert.fail, modal: assert.fail }, ["daytona"]);
  for (const query of [{}, { live: "false" }]) {
    assert.equal((await f.list(query)).picks.some((p) => p.availability), false);
    assert.deepEqual(f.calls, []);
  }
  await assert.rejects(f.list({ live: "yes" }));
  const { picks, skipped } = await f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
  assert.deepEqual(f.calls, ["lambda"]);
  const offered = picks.find((p) => p.provider === "lambda");
  assert.equal(offered.usd_per_hour, 2.01);
  assert.equal(offered.availability.source, "vendor");
  assert.equal(offered.availability.evidence, "capacity");
  assert.ok(Date.parse(offered.availability.read_at));
  assert.deepEqual(offered.availability.rows, [row("H100")]);
  const declared = picks.find((p) => p.provider === "modal").availability;
  assert.equal(declared.source, "declared");
  assert.equal(declared.evidence, "unknown");
  assert.ok(declared.rows.every((r) => r.regions_with_capacity === null));
  assert.equal(skipped.find((p) => p.provider === "daytona").availability, undefined);
});

test("a failed read is unknown, a confirmed zero names alternatives and a declared alternative remains eligible", async () => {
  const f = setup({ lambda: async () => [row("H100", []), row("A10")], daytona: async () => { throw Error("not-a-secret"); }, modal: assert.fail });
  const result = await f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
  assert.deepEqual(result.picks.map((p) => p.provider), ["modal"]);
  const zero = result.skipped.find((p) => p.provider === "lambda");
  assert.match(zero.reason, /A10.*west/);
  assert.equal(zero.availability.rows.length, 2);
  const unknown = result.skipped.find((p) => p.provider === "daytona");
  assert.equal(unknown.availability.error, failure);
  assert.equal(unknown.availability.evidence, "unknown");
  assert.ok(!JSON.stringify(result).includes("not-a-secret"));
  await f.start("auto", [gpu("H100")]);
  assert.equal(f.runs[0].definition.computer.provider, "modal");
});

for (const action of ["discovery", "auto", "lambda"]) test(action + " starts the capacity budget after slow readiness checks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const budgets = [];
  const f = setup({ lambda: async ({ deadline }) => {
    budgets.push(deadline - Date.now());
    return [row("A10")];
  } });
  f.deps.ready = async () => {
    t.mock.timers.tick(3500);
    return { ok: true };
  };
  if (action === "discovery") {
    const result = await f.list({ live: "true", gpu_type: "A10", gpu_count: "1" });
    assert.deepEqual(result.picks.map((pick) => pick.provider), ["lambda"]);
  } else {
    await f.start(action);
    assert.deepEqual(f.runs.map((run) => run.definition.computer.gpu), [gpu("A10")]);
  }
  assert.deepEqual(budgets, [2500]);
});

test("live machine discovery checks the exact dimensions the held router selected for a partial ask", async () => {
  for (const ask of [{ memory_gb: "1" }, { cpus: "4" }]) {
    const checked = [];
    const f = setup({ fly: async ({ cpus, memoryGb }) => {
      checked.push([cpus, memoryGb]);
      return [{ type: "shared", regions_with_capacity: ["ams"] }];
    } });
    const { picks } = await f.list({ live: "true", ...ask });
    assert.equal(picks[0].provider, "fly");
    const { size } = picks[0];
    assert.deepEqual(checked, [[size.cpus, size.memory_gb]]);
  }
});

test("parallel reads share a deadline, cancel a hung read at 2500 ms and preserve other picks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let signal;
  const f = setup({ lambda: async (ctx) => { signal = ctx.signal; return new Promise(() => {}); }, daytona: async () => [row("H100")] });
  const request = f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
  await new Promise(setImmediate);
  assert.equal(f.calls.length, 2);
  t.mock.timers.tick(2499);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  const result = await request;
  assert.equal(signal.aborted, true);
  assert.equal(result.skipped[0].availability.error, timeout);
  assert.equal(result.picks[0].provider, "daytona");
});

test("ordered starts share one read, respect type and count, and transfer a private single-use snapshot", async () => {
  for (const provider of ["auto", "lambda"]) {
    const f = setup({ lambda: async () => [row("H100", ["west"], 8), row("A10")] });
    await f.start(provider);
    assert.deepEqual(f.calls, ["lambda"]);
    assert.deepEqual(f.runs.map((run) => run.definition.computer.gpu), [gpu("A10")]);
    assert.ok(!JSON.stringify(f.runs).includes("sku-A10"));
    const { takeChoice } = await import("../dist/computer-availability.js");
    const id = f.runs[0].run_id;
    assert.equal((await takeChoice(f.walks, id, "lambda")).row.type, "sku-A10");
    assert.equal(await takeChoice(f.walks, id, "lambda"), undefined);
  }
});

test("a capacity refusal issues no launch, names available alternatives and never leaks credential errors", async () => {
  for (const provider of ["auto", "lambda"]) {
    for (const failed of [true, false]) {
      const f = setup({ lambda: async () => { if (failed) throw Error("not-a-secret"); return [row("B200")]; } });
      await assert.rejects(f.start(provider), (error) => {
        assert.equal(error.code, "computer_unavailable");
        assert.match(error.message, failed ? /Capacity check failed/ : /B200.*west/);
        assert.doesNotMatch(error.message, /not-a-secret/);
        return true;
      });
      assert.equal(f.runs.length, 0);
    }
  }
});

test("one credential context coalesces reads, and a later decision checks again", async () => {
  const { capacityResolver } = await import("../dist/computer-availability.js");
  const entry = PROVIDERS.find((p) => p.id === "fly");
  let reads = 0;
  const load = async () => ({ available: async (ctx) => {
    reads++;
    assert.deepEqual([ctx.cpus, ctx.memoryGb], [3, 5]);
    return [];
  } });
  for (const n of [1, 2]) {
    const resolve = capacityResolver(load, { cpus: 3, memoryGb: 5 });
    await Promise.all([resolve(entry), resolve(entry)]);
    assert.equal(reads, n);
  }
});

test("the shared three-second budget and an earlier caller deadline bound late vendor loads", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { capacityResolver } = await import("../dist/computer-availability.js");
  const entry = PROVIDERS.find((p) => p.id === "lambda");
  for (const budget of [3000, 700]) {
    let release;
    const resolve = capacityResolver(async (id) => id === "fly" ? { available: async () => [] } : new Promise((done) => { release = done; }), {}, Date.now() + (budget === 3000 ? 9000 : budget));
    await resolve(PROVIDERS.find((p) => p.id === "fly"));
    t.mock.timers.tick(budget - 50);
    let done = false;
    const pending = resolve(entry).then((r) => { done = true; return r; });
    t.mock.timers.tick(49);
    await new Promise(setImmediate);
    assert.equal(done, false);
    t.mock.timers.tick(1);
    assert.equal((await pending).error, timeout);
    let reads = 0;
    release({ available: () => { reads++; } });
    await new Promise(setImmediate);
    assert.equal(reads, 0);
  }
});

test("catalog and account limits cannot produce a capacity claim", async () => {
  const { capacityResolver } = await import("../dist/computer-availability.js");
  const resolve = capacityResolver(assert.fail, {});
  for (const [id, evidence] of [["northflank", "catalog"], ["maritime", "quota"], ["browserbase", "quota"], ["orgo", "quota"]]) {
    const result = await resolve(PROVIDERS.find((p) => p.id === id));
    assert.equal(result.evidence, evidence);
    assert.equal(result.source, "declared");
    assert.ok(result.rows.every((r) => r.regions_with_capacity === null));
  }
});

test("the cheapest fitting alias wins inside one choice, with no trust across providers or after expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { capacityFit, takeChoice, sweepChoices } = await import("../dist/computer-availability.js");
  const entry = PROVIDERS.find((p) => p.id === "lambda");
  const offered = { ...row("H100-PCIe"), aliases: ["H100"] };
  const result = { source: "vendor", rows: [{ ...row("H100"), usd_per_hour: 5 }, offered] };
  assert.equal(capacityFit(entry, result, { gpu: gpu("H100") }).row, offered);
  for (const size of [{ cpus: 32 }, { memoryGb: 226 }]) assert.ok(capacityFit(entry, result, { ...size, gpu: gpu("H100") }).reason);
  const f = setup({ lambda: async () => [offered] });
  await f.start();
  const run = f.runs[0].run_id;
  assert.equal(await takeChoice(f.walks, run, "other"), undefined);
  assert.equal((await f.walks.all({ prefix: "computer.capacity." })).length, 1);
  t.mock.timers.tick(5000);
  await sweepChoices(f.walks, Date.now());
  assert.equal((await f.walks.all({ prefix: "computer.capacity." })).length, 0);
  await f.start();
  t.mock.timers.tick(5000);
  assert.equal(await takeChoice(f.walks, f.runs[1].run_id, "lambda"), undefined);
});

test("a claim hands its own fresh selection to the provider once", async (t) => {
  const { saveChoice, takeChoice } = await import("../dist/computer-availability.js");
  const { traceClaim } = await import("./workspace-computer-trace.mjs");
  const { store, claim, hooks } = traceClaim(t, { kind: "sandbox", provider: "lambda", gpu: gpu("H100") });
  const offered = row("H100");
  await saveChoice(store.settings, "run", "lambda", offered, new Date().toISOString());
  let seen;
  hooks.create = (_spec, choice) => { seen = choice; };
  const result = await claim(3, { startNow: true, noFolder: true });
  assert.deepEqual(seen.row, offered);
  assert.equal(await takeChoice(store.settings, "run", "lambda"), undefined);
  await result.release();
});

test("an ordered start never spends a vendor read on a provider that cannot run any requested shape", async () => {
  const f = setup({ lambda: async () => [row("A10")], daytona: assert.fail, fly: assert.fail });
  await f.start("auto", [gpu("A10")]);
  assert.deepEqual(f.calls, ["lambda"]);
  assert.equal(f.runs[0].definition.computer.provider, "lambda");
  await assert.rejects(f.start("daytona", [gpu("A10")]), { code: "computer_unavailable" });
  assert.deepEqual(f.calls, ["lambda"]);
});

test("a blocked named provider cannot load its credential context for an ordered start", async () => {
  const f = setup({ lambda: assert.fail }, ["lambda"]);
  await assert.rejects(f.start("lambda"), /disabled here/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.runs.length, 0);
});

test("discovery does not reserve stock, and a fresh start tries preferences before price", async () => {
  let discovery = true;
  const f = setup({ lambda: async () => discovery ? [row("H100")] : [row("A10")], daytona: async () => [row("H100")] });
  await f.list({ live: "true" });
  discovery = false;
  await f.start();
  assert.equal(f.runs[0].definition.computer.provider, "daytona");
  assert.equal(f.runs[0].definition.computer.gpu.type, "H100");
  assert.equal(f.calls.filter((id) => id === "lambda").length, 2);
});

test("catalog-only GPUs appear in live picks and skips, but ordered starts cannot choose one via an alias", async () => {
  const { create } = await import("@parcha/agentrun-computer/lambda");
  const { fakeLambda, offer } = await import("../../computer/test/fake-lambda.mjs");
  for (const provider of ["auto", "lambda"]) {
    const vendor = fakeLambda();
    vendor.types = {
      "gpu_1x_h100-next": offer("gpu_1x_h100-next", ["west"], 100),
      gpu_1x_a10: offer("gpu_1x_a10", ["east"], 150),
    };
    const adapter = await create(vendor.options);
    const f = setup({ lambda: (ctx) => adapter.available(ctx) });
    await f.start(provider);
    assert.deepEqual(f.runs.map((run) => run.definition.computer.gpu), [gpu("A10")]);
    const offered = await f.list({ live: "true", gpu_type: "A10", gpu_count: "1" });
    assert.deepEqual(offered.picks[0].availability.rows.map((r) => [r.type, r.startable]), [
      ["gpu_1x_h100-next", false], ["gpu_1x_a10", undefined],
    ]);
    const result = await f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
    assert.equal(result.picks.length, 0);
    assert.deepEqual(result.skipped[0].availability.rows, offered.picks[0].availability.rows);
    assert.doesNotMatch(result.skipped[0].reason, /H100-NEXT/);
    assert.equal(vendor.launches.length, 0);
  }
});

test("Daytona discovery shows on-demand shapes beyond the snapshot without making them launch choices", async () => {
  const { create } = await import("@parcha/agentrun-computer/daytona");
  const box = (gpuCount, onDemand) => ({ gpuCount, onDemand, spot: 2 });
  const capacity = ["H100", "H200", "B200"].map((gpuType) => ({
    gpuType, availableOnDemand: 4, availableSpot: 8,
    availableSandboxes: gpuType === "H100" ? [box(1, 0), box(2, 1)] : [box(1, 2)],
  }));
  const adapter = create({ apiKey: "fake-test-key", organizationId: "own",
    fetch: async () => Response.json({ observedAt: "2026-01-01T00:00:00Z", capacity }) });
  const reads = { daytona: (ctx) => adapter.available(ctx) };
  const f = setup(reads);
  const result = await f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
  assert.equal(result.picks.length, 0);
  assert.deepEqual(result.skipped[0].availability.rows.map((r) => r.gpu), [gpu("H100", 2), gpu("H200"), gpu("B200")]);
  await assert.rejects(f.start("daytona", [gpu("H100")]), { code: "computer_unavailable" });
  assert.equal(f.runs.length, 0);

  // Even if the descriptor grows another GPU, the selected snapshot still has to support it.
  capacity[0].availableSandboxes[0].onDemand = 1;
  const listed = await f.list({ live: "true", gpu_type: "H100", gpu_count: "1" });
  const [offer] = listed.picks[0].availability.rows;
  assert.equal(offer.startable, undefined);
  assert.equal(Object.hasOwn(offer, "usd_per_hour"), false);
  assert.match(offer.billing, /without an hourly price/);
  const entry = PROVIDERS.find((p) => p.id === "daytona");
  const capabilities = entry.capabilities.map((c) => c.gpu ? { ...c, gpu: { ...c.gpu, types: ["H200", "H100"] } } : c);
  for (const provider of ["daytona", "auto"]) {
    const next = setup(reads, [], [{ ...entry, capabilities }]);
    await next.start(provider, [gpu("H200"), gpu("H100")]);
    assert.deepEqual(next.runs.map((run) => run.definition.computer.gpu), [gpu("H100")]);
  }
  assert.ok(result.skipped[0].availability.rows.every((r) => r.startable === false));
});
