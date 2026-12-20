// A run's computer start through the real hosted adapter (HostedProvider over the
// computer package's fake host) where the first machine is given up on and its delete is refused while the vendor's
// listing leaves it out (the lag the change is about): one create only, no second machine beside it, no interval opened,
// and the start's hold given back. The same with the delete taken: the start is tried again once (availability).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HostedProvider, readBackOf } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { fakeHost } = await import("../../computer/test/fake-host.mjs");
const { HostError } = await import("../../computer/dist/host.js");

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "computer-left-hosted-")));
  dirs.push(dir);
  return dir;
};
const TIMEOUTS = { requestMs: 2_000, createMs: 400, uploadMs: 2_000, execMs: 2_000, helloMs: 300, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 200, listedStableMs: 0, mountMs: 2_000 };
const FAST = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 };

/** A ledger with room for one held stretch at a time; records each hold admitted and given back. */
function ledger() {
  const held = new Set();
  const record = { admitted: [], givenBack: [] };
  const paid = {
    admit: async (request) => {
      if (request.hold && !request.owed && held.size >= 1) throw Object.assign(new Error("This run reached its spend cap."), { code: "spend_cap_reached", forGood: true });
      if (request.hold) held.add(request.id);
      record.admitted.push(request.id);
      return {};
    },
    settle: async (id, usd, options) => {
      if (options?.givenBack) record.givenBack.push(id);
      held.delete(id);
      return usd;
    },
  };
  return { record, compute: { ledger: { paid }, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.0001" }, every: () => () => {} } };
}

/** The first machine fails as `first` says ("poll": never reads running; "broken": the create makes it, then throws);
 *  its delete is refused where `refuse`; the listing leaves it out once it is made ("poll") or once its delete was asked
 *  ("broken"). `live` holds, at each create, how many machines were up. */
function hosted(first, refuse) {
  let firstId;
  const fake = fakeHost({
    onStep: (step, m) => {
      if (m === undefined || m.id !== firstId) return undefined;
      if (first === "poll" && step === "get" && !m.stuck) {
        m.stuck = true;
        m.state = "starting";
        m.startingReads = Number.MAX_SAFE_INTEGER;
      }
      return undefined;
    },
  });
  const live = [];
  let creates = 0;
  const host = Object.create(fake.host);
  Object.assign(host, {
    async create(req, ctx) {
      live.push(fake.live().length);
      creates += 1;
      const before = new Set(fake.machines.keys());
      try {
        const made = await fake.host.create(req, ctx);
        if (creates === 1) {
          firstId = made.id;
          if (first === "poll") fake.machines.get(made.id).hidden = Number.MAX_SAFE_INTEGER;
          // The create made the machine, then broke (a plain 502): its id never comes back.
          if (first === "broken") throw new Error("502: Bad Gateway");
        }
        return made;
      } finally {
        if (creates === 1 && firstId === undefined) firstId = [...fake.machines.keys()].find((id) => !before.has(id));
      }
    },
    async delete(id, ctx) {
      if (id === firstId) {
        const m = fake.machines.get(id);
        if (first === "broken") m.hidden = Number.MAX_SAFE_INTEGER;
        if (refuse) throw new HostError("vendor", "503 from the vendor");
      }
      return fake.host.delete(id, ctx);
    },
  });
  const dir = scratch();
  const daemonPath = join(dir, "computerd");
  writeFileSync(daemonPath, "a stand-in for computerd, linux/amd64\n");
  const provider = new HostedProvider(host, { daemonPath, timeouts: TIMEOUTS, kind: "desktop" });
  provider.prepareImage = async () => ({ ok: true, value: "agentrun/computer:test" });
  return { fake, provider, live, creates: () => creates };
}

async function claimOn(provider, compute) {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const sealed = new Map();
  const intervals = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed.keys()].map((name) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: {
      opened: async (row) => void intervals.set(row.providerId, { ...row, endedAt: null }),
      kept: async () => {},
      ended: async (_provider, id, at) => { const row = intervals.get(id); if (row && row.endedAt === null) row.endedAt = at; },
      booked: async () => {},
      forRun: async () => [...intervals.values()],
    },
  };
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", "fake-test-key");
  const lines = [];
  const answer = computerForClaim(
    { runId: "run-1", epoch: 3, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "desktop", provider: "e2b" } },
    store,
    { mode: 1, kinds: KINDS, sealKey, providers: { e2b: () => provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none", cpus: 2, memoryMb: 2048 }), workspace: localWorkspace(root), check: { readBackOf, epoch: 3 }, revokeMount: async () => {}, log: (line) => void lines.push(line), launchRetry: FAST, compute },
  );
  // A lazy computer is made by the run's first tool call; an eager one (desktop) by the claim itself.
  const made = answer.then((claimed) => (claimed.computer?.lazy ? bookedIn({ call: "toolu_0", pause: async () => {} }, () => claimed.computer.lazy.make()) : undefined));
  return { answer, made, lines, intervals };
}

for (const first of ["poll", "broken"]) {
  test(`a ${first} first machine whose delete is refused while the listing leaves it out: one create only, no interval, the hold given back`, { timeout: 30_000 }, async () => {
    const { fake, provider, live, creates } = hosted(first, true);
    const { record, compute } = ledger();
    const { made, lines, intervals } = await claimOn(provider, compute);
    await assert.rejects(made, /computer_unavailable|could not start|not reached|gone/i);
    assert.equal(creates(), 1, `one create only (live at each create: ${JSON.stringify(live)}):\n${lines.join("\n")}`);
    assert.equal(lines.filter((line) => line.includes("computer start, try") || line.includes("trying once more")).length, 0, lines.join("\n"));
    assert.deepEqual([...intervals.keys()], [], "no interval opened: nothing billed to the run for the left machine");
    assert.ok(record.admitted.length >= 1, `the start held its stretch: ${JSON.stringify(record)}`);
    assert.deepEqual(record.admitted.filter((id) => !record.givenBack.includes(id)), [], `every hold given back: ${JSON.stringify(record)}`);
    assert.equal(fake.live().length, 1, "the left machine is the only one up (it ends at its deadline)");
  });

  test(`availability: a ${first} first machine whose delete is taken is tried again once, never two up, one interval`, { timeout: 30_000 }, async () => {
    const { fake, provider, live, creates } = hosted(first, false);
    const { record, compute } = ledger();
    const { answer, made, lines, intervals } = await claimOn(provider, compute);
    await made;
    const claimed = await answer;
    assert.equal(creates(), 2, lines.join("\n"));
    assert.deepEqual(live, [0, 0], "each create was made with none of the run's machines up");
    assert.equal([...intervals.values()].filter((row) => row.endedAt === null).length, 1);
    assert.ok(record.givenBack.length >= 1, `the failed try's hold given back: ${JSON.stringify(record)}`);
    await claimed.release();
    const end = Date.now() + 5_000;
    while (fake.live().length > 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fake.live().length, 0);
  });
}
