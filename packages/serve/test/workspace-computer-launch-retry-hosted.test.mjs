// A run's computer start tried again through the computer package's real hosted adapter (HostedProvider) over its fake
// host (../../computer/test/fake-host.mjs): each of the three steps a start says "couldn't be reached" for (the create's
// answer that never came, the status poll that never read running, the daemon's hello that never answered) fails its
// try, the try's machine is deleted (by the claim before the next create, or by the adapter as it lands), the next try
// makes the run's computer, and at no point are two machines of the run up: every create is made with none of the run's
// live, and the run's release leaves none.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HostedProvider, readBackOf } from "@parcha/agentrun-computer";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { fakeHost, Late } = await import("../../computer/test/fake-host.mjs");

// The adapter's timers and AbortSignal.timeout are unref'd, as a server's are: a test whose only wait is one of them would
// end with the event loop empty (Node 22's runner cancels it). A server's own loop holds them; here a ref'd timer does.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-launch-retry-hosted-")));
  dirs.push(dir);
  return dir;
};
const TIMEOUTS = { requestMs: 2_000, createMs: 400, uploadMs: 2_000, execMs: 2_000, helloMs: 300, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 200, listedStableMs: 0, mountMs: 2_000 };
const FAST = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 };

/** A hosted provider over the fake host whose first machine fails as `first` says; `live` holds, at each create, how
 *  many of the run's machines were up. */
function hosted(first, fakeOptions = {}) {
  let firstId;
  const fake = fakeHost({
    ...fakeOptions,
    onStep: (step, m) => {
      if (m === undefined || m.id !== firstId) return undefined;
      // The status poll that never reads running.
      if (first === "poll" && step === "get" && !m.stuck) {
        m.stuck = true;
        m.state = "starting";
        m.startingReads = Number.MAX_SAFE_INTEGER;
      }
      // The daemon's hello that never answers.
      if (first === "hello" && step === "hello") return new Promise(() => {});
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
      // The create that answers past its bound (createMs and the adapter's 5 s slack): the machine lands after the try
      // gave up on it.
      if (creates === 1 && first === "late") await new Promise((resolve) => setTimeout(resolve, TIMEOUTS.createMs + 6_000));
      const made = await fake.host.create(req, ctx);
      if (creates === 1) firstId = made.id;
      // The create's answer that never came: the machine is made, its id never returned.
      if (creates === 1 && first === "create") throw new Late("the answer never came back");
      return made;
    },
  });
  const dir = scratch();
  const daemonPath = join(dir, "computerd");
  writeFileSync(daemonPath, "a stand-in for computerd, linux/amd64\n");
  const provider = new HostedProvider(host, { daemonPath, timeouts: TIMEOUTS, kind: "desktop" });
  // E2B's descriptor, which the claim reads, says it prepares its image: the fake's is ready as it is.
  provider.prepareImage = async () => ({ ok: true, value: "agentrun/computer:test" });
  return { fake, provider, live };
}

async function claimOn(provider) {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const sealed = new Map();
  const intervals = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed.keys()].map((name) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    // The run's computer intervals, what its compute is billed by: each opened, and each delete's end.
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
  const answer = await computerForClaim(
    { runId: "run-1", epoch: 3, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "desktop", provider: "e2b" } },
    store,
    { mode: 1, kinds: KINDS, sealKey, providers: { e2b: () => provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), workspace: localWorkspace(root), check: { readBackOf, epoch: 3 }, revokeMount: async () => {}, log: (line) => void lines.push(line), launchRetry: FAST },
  );
  return { answer, lines, intervals };
}

const until = async (done, what, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

for (const [first, said] of [["create", /timeout/], ["poll", /did not start within/], ["hello", /hello/]]) {
  test(`a start whose ${first} step times out is tried again: the first machine deleted, one made in its place, never two up`, { timeout: 30_000 }, async () => {
    const { fake, provider, live } = hosted(first);
    const { answer, lines, intervals } = await claimOn(provider);
    const tried = lines.filter((line) => line.includes("computer start, try"));
    assert.equal(tried.length, 1, lines.join("\n"));
    assert.match(tried[0], /was not reached \(timeout\)/);
    assert.match(tried[0], said);
    assert.deepEqual(live, [0, 0], "each create was made with none of the run's machines up");
    await until(() => fake.live().length === 1, "only the run's computer is up");
    assert.equal(fake.machines.size, 2, "two machines made in all, the first one deleted");
    const open = [...intervals.values()].filter((row) => row.endedAt === null).map((row) => row.providerId);
    assert.deepEqual(open, [answer.computer.computer.id], "one interval open, the run's computer's: never two billed at once");
    await answer.release();
    await until(() => fake.live().length === 0, "the run's release leaves none");
  });
}

test("a create that lands after its try gave up is deleted as it lands; the run's computer is the next try's, and the late one is never the run's", { timeout: 30_000 }, async () => {
  const { fake, provider, live } = hosted("late");
  const { answer, lines, intervals } = await claimOn(provider);
  const tried = lines.filter((line) => line.includes("computer start, try"));
  assert.equal(tried.length, 1, lines.join("\n"));
  assert.match(tried[0], /was not reached \(timeout\)/);
  assert.deepEqual(live, [0, 0], "the second create was made while the first had not landed");
  assert.deepEqual([...intervals.keys()], [answer.computer.computer.id], "only the run's computer is billed to it: the late one never had an interval");
  const ours = answer.computer.computer.id;
  // The first lands now, after the run already has its computer: it is deleted as it lands.
  await until(() => fake.machines.size === 2, "the late create landed", 15_000);
  await until(() => fake.live().length === 1, "the late machine deleted as it landed");
  assert.deepEqual(fake.live().map((m) => m.id), [ours], "the one up is the run's own");
  assert.notEqual([...fake.machines.keys()].find((id) => id !== ours), undefined);
  await answer.release();
  await until(() => fake.live().length === 0, "the run's release leaves none");
});
// Played once more on this commit.
