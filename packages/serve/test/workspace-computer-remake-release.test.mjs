import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { readBackOf } from "@parcha/agentrun-computer";
import { runCap, TOOL_SESSION } from "../../run-adapters/dist/kernel/cap/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

function gate() {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  return { entered: entered.promise, resume: held.resolve, wait() { entered.resolve(); return held.promise; } };
}

const ok = (value) => ({ ok: true, value });
const refused = { ok: false, error: { code: "vendor", vendor: "modal", message: "unavailable" } };
const groups = ["exec", "files", "processes", "screen", "input.pointer", "input.keys"];
const hello = { version: "0", kind: "linux", os: "linux", arch: "amd64", groups };

async function scenario(t, row) {
  const { store, dir, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner", { leaseMs: 60_000 });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const now = () => clock.now;
    const sessions = journalSessions(harness, ctx, store);
    const paid = await runCap({ sessions, capUsd: () => 10, now, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const events = [];
    const mark = (event) => events.push([event, now() - T0]);
    const deleting = gate(), creating = gate(), ending = gate();
    const releasing = Promise.withResolvers();
    const logs = [];
    const booking = row === "owed" ? {
      ...paid,
      admit: async (request) => {
        if (request.ref) throw new Error("booking refused");
        return paid.admit(request);
      },
    } : paid;
    const intervals = store.computerIntervals;
    const writes = {
      ...intervals,
      async ended(provider, id, at) {
        mark("end " + id);
        if (row === "write failed" && id === "c1" && at === T0 + 1000) throw new Error("offline");
        if (row === "end pending" && id === "c1" && at === T0 + 1000) await ending.wait();
        await intervals.ended(provider, id, at);
        // The claim lets go as the delete has answered and its interval's end is written: no second delete.
        if (row === "answered" && id === "c1") {
          clock.now += 1000;
          releasing.resolve(answer.release());
        }
      },
    };
    const machine = fakeComputer(dir);
    let made = 0, attempts = 0;
    const provider = {
      id: "modal", version: "0",
      capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
      check: () => [], prepareImage: async () => ok("prepared"), list: async () => ok([]),
      async create() {
        if (++made > 1) {
          await creating.wait();
          if (row === "failed remake") return refused;
        }
        const id = row === "id reused" ? "c1" : "c" + made;
        return ok({ id, name: id });
      },
      async attach({ id }) {
        return ok({ id, name: id, spec: { image: "prepared", network: "none", mount: (await machine.readBack()).value } });
      },
      async connect() {
        const generation = made;
        const client = {
          call(method, params) {
            if (method === "files.stat" && generation === 1)
              return { ok: false, error: { code: "gone", goneReason: "provider_deleted", message: "gone" } };
            return machine.client.call(method, params);
          },
          close() {},
        };
        return ok({ hello, client, close: async () => { mark("close " + generation); } });
      },
      async release({ id }, how) {
        assert.equal(how, "delete");
        mark("delete " + id);
        if (row === "both rejected") throw new Error("still offline");
        if (++attempts === 1) {
          if (row === "overlap") await deleting.wait();
          if (row === "not ok") return refused;
          if (row === "rejected") throw new Error("offline");
        }
        return ok();
      },
    };
    const answer = await computerForClaim({
      runId: "run-1", server: "0123456789ab", startedAt: T0, epoch: claim.epoch,
      computer: { kind: "sandbox", provider: "modal" },
    }, row === "no writer" ? {} : { computerIntervals: writes }, {
      mode: 2, kinds: KINDS, startNow: true, recreates: 1, now,
      keyOf: async () => "fixture", providers: { modal: () => provider },
      spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "open", cpus: 2, memoryMb: 4096 }),
      workspace: localWorkspace(dir), check: { readBackOf, epoch: claim.epoch },
      revokeMount: async () => { mark("revoke"); },
      compute: {
        env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_MODAL: "0.001" },
        ledger: { paid: booking }, every: () => () => mark("cancel"),
      },
      log: (line) => logs.push(line),
    });
    const call = () => bookedIn({ call: "tool", pause: async () => {} },
      () => answer.computer.computer.client.call("files.stat", { path: "/workspace" }));
    events.length = 0;
    clock.now += 1000;
    if (row !== "healthy") assert.equal((await call()).error.code, "gone");
    if (row === "healthy" || row === "never attempted") {
      await answer.release();
    } else {
      const waiting = call();
      if (row === "answered") {
        await releasing.promise;
      } else if (row === "overlap" || row === "end pending") {
        // A later successful delete can win while the first is still in flight.
        const held = row === "overlap" ? deleting : ending;
        await held.entered;
        clock.now += 1000;
        await answer.release();
        clock.now += 1000;
        held.resume();
      }
      if (row !== "answered") await creating.entered;
      if (row === "overlap" || row === "end pending" || row === "answered") {
        creating.resume();
        assert.equal((await waiting).error.code, "gone");
      } else if (row === "failed remake" || row === "id reused" || row === "published") {
        creating.resume();
        assert.equal((await waiting).ok, row !== "failed remake");
        clock.now += 1000;
        await answer.release();
      } else {
        clock.now += 1000;
        if (row === "both rejected") await assert.rejects(answer.release(), /still offline/);
        else await answer.release();
        creating.resume();
        assert.equal((await waiting).error.code, "gone");
      }
    }
    if (row === "write failed") assert.ok(logs.includes("the computer interval of modal c1 was not written: offline"));
    await answer.settle();
    const data = {
      intervals: await intervals.forRun("run-1"),
      owed: await intervals.owedForRun("run-1"),
      ledger: await sessions.read(TOOL_SESSION),
      spent: paid.spentUsd(), held: paid.heldUsd(),
    };
    return { data, events };
  } finally {
    await harness.close(ctx);
  }
}

// Literal store and ledger fixtures. The journal clock stays fixed while the meter clock advances.
const at = "2026-11-08T05:00:00.000Z";
const model = "paid:modal's computer time";
// The clock stands still while a computer is made, so its first connection stands at its start.
function interval(providerId, start, end, bookedMs) {
  return {
    runId: "run-1", provider: "modal", providerId, kind: "sandbox", gpuType: null, gpuCount: null,
    cpus: 2, memoryMb: 4096, diskGb: null, startedAt: T0 + start, connectedAt: T0 + start, kept: false, endedAt: end === null ? null : T0 + end, bookedMs,
  };
}
function hold(turn, owed = false) {
  return { kind: "runner.request", data: {
    turn, model, at, inputTokensMax: 0, paid: true, heldUsd: 0.6, charged_by: "modal", tool: "compute",
    ...(owed ? { owed: true } : {}), hold: true,
  } };
}
const returned = (turn) => ({ kind: "runner.turn", data: { turn, usd: 0, givenBack: true, at } });
const rent = (n) => [hold(n), hold(n + 1, true), returned(n + 1), returned(n)];
// One that stands only once the claim has let go: the hold before its create is given back, and nothing else is held.
const late = (n) => [hold(n), returned(n)];
function charge(turn, id, from, to, usd) {
  return [
    { kind: "runner.request", data: {
      turn, model: model + " (vcpu)", at, inputTokensMax: 0, paid: true, heldUsd: usd, charged_by: "modal", tool: "compute",
      tag: "vcpu", owed: true, ref: `compute:modal:${id}:vcpu@${T0 + from}-${T0 + to}`,
    } },
    { kind: "runner.turn", data: { turn, usd, at } },
  ];
}
const one = [...rent(1), ...charge(3, "c1", 0, 1000, 0.002)];
const debt = [{
  runId: "run-1", provider: "modal", providerId: "c1", from: T0, to: T0 + 1000,
  priced: [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.001 }],
}];
const first = interval("c1", 0, 1000, 1000);
const second = interval("c2", 2000, 2000, 0);
const delayed = interval("c2", 3000, 3000, 0);
const repair = interval("c1", 0, 2000, 1000);
// Its delete landed a second after its loss: the machine's row says so, and that second is not charged.
const keptRunning = interval("c2", 1000, 2000, 1000);
const bytes = (intervals, ledger, spent, owed = []) => JSON.stringify({ intervals, owed, ledger, spent, held: 0 });
const snapshots = {
  healthy: bytes([first], one, 0.002),
  "never attempted": bytes([first], one, 0.002),
  confirmed: bytes([first, second], [...one, ...late(4)], 0.002),
  overlap: bytes([repair, delayed], [...one, ...late(4)], 0.002),
  answered: bytes([first, second], [...one, ...late(4)], 0.002),
  "write failed": bytes([repair, second], [...one, ...late(4)], 0.002),
  "not ok": bytes([repair, second], [...one, ...late(4)], 0.002),
  rejected: bytes([repair, second], [...one, ...late(4)], 0.002),
  "failed remake": bytes([first], [...one, hold(4), returned(4)], 0.002),
  published: bytes([first, keptRunning], [...one, ...rent(4), ...charge(6, "c2", 1000, 2000, 0.002)], 0.004),
  "id reused": bytes([interval("c1", 0, 1000, 2000)], [...one, ...rent(4), ...charge(6, "c1", 1000, 2000, 0.002)], 0.004),
  owed: bytes([interval("c1", 0, 1000, 0), second], [...rent(1), ...late(3)], 0, debt),
  "no writer": bytes([], [...one, ...late(4)], 0.002),
  "both rejected": bytes([interval("c1", 0, null, 1000), interval("c2", 2000, null, 0)], [...one, ...late(4)], 0.002),
  "end pending": bytes([repair, delayed], [...one, ...late(4)], 0.002),
};

// Close names the connection generation. Delete and interval end name the provider id.
// Cancel is the live meter timer being stopped. An already stopped meter has no timer to cancel.
const during = (ms, ...steps) => steps.map((step) => [step, ms]);
const old = ["close 1", "delete c1"];
const fresh = ["close 2", "delete c2", "cancel", "end c2"];
// Late: no meter runs for it, so none is stopped.
const freshLate = ["close 2", "delete c2", "end c2"];
// A lost one's meter stops at its loss, before its delete is asked for, whatever that delete answers.
const done = during(1000, "cancel", ...old, "end c1", "revoke");
const refusedDelete = during(1000, "cancel", ...old, "revoke");
const retry = [...refusedDelete, ...during(2000, ...old, "end c1", "revoke", ...freshLate)];
const traces = {
  healthy: during(1000, ...old, "cancel", "end c1", "revoke"),
  "never attempted": done,
  confirmed: [...done, ...during(2000, "revoke", ...freshLate)],
  overlap: [...during(1000, "cancel", ...old), ...during(2000, ...old, "end c1", "revoke"), ...during(3000, "end c1", "revoke", ...freshLate)],
  answered: [...during(1000, "cancel", ...old, "end c1"), ...during(2000, "revoke", "revoke", ...freshLate)],
  "write failed": [...done, ...during(2000, ...old, "end c1", "revoke", ...freshLate)],
  "not ok": retry,
  rejected: retry,
  "failed remake": [...done, ...during(2000, "revoke")],
  published: [...done, ...during(2000, ...fresh, "revoke")],
  "id reused": [...done, ...during(2000, "close 2", "delete c1", "cancel", "end c1", "revoke")],
  owed: [...done, ...during(2000, "revoke", ...freshLate)],
  "no writer": [...during(1000, "cancel", ...old, "revoke"), ...during(2000, ...old, "revoke", "close 2", "delete c2")],
  "both rejected": [...refusedDelete, ...during(2000, ...old, "revoke", "close 2", "delete c2")],
  "end pending": [...during(1000, "cancel", ...old, "end c1"), ...during(2000, ...old, "end c1", "revoke"), ...during(3000, "revoke", ...freshLate)],
};

// Holds let go unused settle concurrently, so their give-backs land in either order. Every other ledger row
// keeps its exact place, the give-backs compare as a set, and each must come after its own turn's hold.
function settled(json) {
  const value = JSON.parse(json);
  const held = new Set(), givenBack = [], rest = [];
  for (const row of value.ledger) {
    if (row.kind === "runner.request") held.add(row.data.turn);
    if (row.kind !== "runner.turn" || !row.data.givenBack) rest.push(row);
    else {
      assert.ok(held.has(row.data.turn), `turn ${row.data.turn} given back before its hold`);
      givenBack.push(JSON.stringify(row));
    }
  }
  return { ...value, ledger: rest, givenBack: givenBack.sort() };
}

for (const [row, expected] of Object.entries(snapshots)) {
  test(`claim release preserves the interval and ledger (${row})`, async (t) => {
    const { events, data } = await scenario(t, row);
    assert.deepEqual(settled(JSON.stringify(data)), settled(expected));
    assert.deepEqual(events, traces[row]);
  });
}
