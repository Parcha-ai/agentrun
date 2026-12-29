// A computer whose delete the vendor did not take is removed by the janitor's next pass, because its run is over, whatever
// its deadline, and the pass says so. Two ways it is left: a Stop during the computer's start, whose delete was sent but not
// taken and whose wait for it to go was cut off (hosted/provider.ts #abandon: "the wait for it to go was aborted"), and a
// computer refused at attach after it was made, whose delete was not taken either. The provider is the hosted adapter over
// the computer package's fake host; the janitor is the real one over a store of one ended run.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost } from "../../computer/test/fake-host.mjs";
import { startJanitor } from "../dist/workspace/computer-janitor.js";

const { HostedProvider } = await import("../../computer/dist/hosted/provider.js");
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "left-cleanup-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 300, pollMs: 5, listedMs: 300, listedStableMs: 0, mountMs: 2_000 };

const NOW = Date.now();
const SERVER = "0123456789ab";
const START = NOW - 3_600_000;
const LABELS = { "agentrun.run": "run-mine", "agentrun.epoch": "1", "agentrun.run.server": SERVER, "agentrun.run.start": String(START) };
const SPEC = { image: "agentrun/computer:test", lifetimeMs: 23 * 3_600_000, network: "none", labels: LABELS };
const ENDED = { id: "run-mine", state: "ended", epoch: 1, endedAt: NOW - 600_000, runner: null, claimedUntil: null, held: undefined, purgedAt: null, importedFrom: null, startedAt: START };
const store = { runs: { get: async () => ENDED, list: async () => [ENDED], heldAt: async () => undefined }, computerLedger: {}, settings: { putIfAbsent: async () => ({ v: 1, id: SERVER }), get: async () => undefined, all: async () => [] }, sealedKeys: { clock: async () => NOW } };

/** The fake host with a delete the vendor does not take on its first call , and takes after. */
function host(options) {
  const fake = fakeHost({ ...options, facts: { lifetime: "janitor" } });
  let first = true;
  const real = fake.host.delete.bind(fake.host);
  fake.host.delete = async (id, ctx) => {
    if (first) {
      first = false;
      return;
    }
    return real(id, ctx);
  };
  return fake;
}

const CASES = [
  {
    name: "a Stop during the start: the delete was sent, not taken, and the wait for it to go was cut off",
    async leave() {
      const stop = new AbortController();
      const fake = host({});
      // The person's Stop lands while the computer starts: at the first look at the machine the vendor made.
      const look = fake.host.get.bind(fake.host);
      fake.host.get = async (...args) => {
        stop.abort(new Error("the run was stopped"));
        return look(...args);
      };
      const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
      const failed = await provider.create(SPEC, { requestId: "left-1", signal: stop.signal });
      assert.equal(failed.ok, false);
      assert.match(failed.error.message, /was deleted, and the wait for it to go was aborted/);
      return { fake, provider };
    },
  },
  {
    name: "refused at attach after it was made: its delete was not taken either",
    async leave() {
      const fake = host({});
      const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
      const made = await provider.create(SPEC, { requestId: "left-2" });
      assert.equal(made.ok, true, made.ok ? "" : made.error.message);
      fake.machines.get(made.value.id).box.interfaces = ["lo", "eth0"];
      const refused = await provider.attach({ id: made.value.id });
      assert.equal(refused.error?.code, "refused");
      await provider.release({ id: made.value.id, name: made.value.name }, "delete");
      return { fake, provider };
    },
  },
];

for (const { name, leave } of CASES) {
  test(`${name}: the next pass of the janitor removes the computer, its run being over, and says so`, async (t) => {
    const { fake, provider } = await leave();
    const left = [...fake.machines.values()].filter((machine) => !machine.deleted);
    assert.equal(left.length, 1, "the vendor still has the computer after the delete that was not taken");
    const said = [];
    const computers = {
      kinds: { PROVIDERS: [{ id: "fakehost", label: "fakehost", keys: [] }] },
      providers: { fakehost: async () => provider },
      keyOf: async () => "k",
      keyTable: { keys: { fakehost: [] }, labels: {} },
    };
    const janitor = startJanitor({ store, computers, env: {}, log: (line) => said.push(line), everyMs: 60_000, now: () => NOW });
    t.after(() => janitor.close());
    await janitor.first;
    assert.equal([...fake.machines.values()].filter((machine) => !machine.deleted).length, 0, `removed, though its deadline is a day away: ${JSON.stringify(said)}`);
    assert.ok(said.some((line) => /ended fakehost's computers/.test(line)), `said: ${JSON.stringify(said)}`);
  });
}
