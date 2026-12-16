// A count of an Archil call is written outside pi's session, but on the claim's fenced journal: when the store fences that
// write (another claimant took the run), the runner loses the claim there, as it would on a commit of pi's. Nothing more
// of the stale claim reaches the store, and the run ends under a claim of its own. In the runner's process and in a run
// process of its own.
//
// Red before the fix: in the runner's process the spec wrote the count on the store's journal directly, so the fence
// refusal never reached the runner's fence; the stale claim went on and committed twice more.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { PATH } from "./workspace-conformance.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const { RunStorage } = await import("../dist/store/journal/storage.js");
const { Fenced } = await import("../dist/store/store.js");

const COUNT = "agentrun.archil_call";
const bash = (ws, script) => ws.exec(["sh", "-c", script], { env: { PATH }, timeoutMs: 10_000 });

/** From the second count on, the journal that wrote it is fenced: every commit it is asked for after is refused, and
 *  counted in `reachedAfter` as having reached the store. */
function fenceAtSecondCount(t) {
  const seen = { counts: 0, stale: undefined, reachedAfter: [] };
  const commit = RunStorage.prototype.commit;
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    if (seen.stale === this) {
      seen.reachedAfter.push(batches.flat().map((w) => (w?.type === "entry" ? w.value?.kind : w?.type)));
      throw new Fenced("run", 1);
    }
    if (batches.flat().some((w) => w?.type === "entry" && w.value?.kind === COUNT) && ++seen.counts === 2) {
      seen.stale = this;
      throw new Fenced("run", 1);
    }
    return commit.call(this, batches, ...rest);
  });
  return seen;
}

for (const held of [false, true]) {
  test(`a fenced Archil count loses the claim ${held ? "in a run process of its own" : "in the runner's process"}: nothing more of it reaches the store`, { timeout: 150_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const control = archilControlFetch();
    const makeDisk = ({ disk: id }) => Object.assign(disk, { id });
    withEnv(t, { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: crypto.randomUUID() });
    const seen = fenceAtSecondCount(t);
    const { api } = await serve(t, {
      archil: { makeDisk, control },
      archilControl: { ...control, makeDisk },
      ...(held ? { childRuns: { log: () => {} } } : {}),
      computerForClaim: async (_launch, _store, deps) => {
        await bash(deps.workspace, "echo first");
        await bash(deps.workspace, "echo second");
        await sleep(300);
        await bash(deps.workspace, "echo third").catch(() => undefined);
        return { release: async () => {} };
      },
    });
    assert.equal((await api("POST", "/agents", agent("custody", { tools: [] }))).status, 201);
    const run = await api("POST", "/agents/custody/runs", { input: { content: "Say hello." }, max_cost_usd: 2 });
    await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.ok(seen.stale, "the second count was fenced");
    assert.deepEqual(seen.reachedAfter, [], "the stale claim's later commits are refused by the runner's fence first");
    assert.equal((await api("GET", `/runs/${run.body.run_id}`)).body.status, "completed");
  });
}
