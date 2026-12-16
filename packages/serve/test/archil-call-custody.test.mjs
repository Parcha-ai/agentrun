// A count of an Archil call is written outside pi's session, but on the claim's fenced journal: when the store fences that
// write (another claimant took the run), the runner loses the claim there, as it would on a commit of pi's. Nothing more
// of the stale claim reaches the store, and the run ends under a claim of its own. For pi's spec in the runner's process and in a run process
// of its own, and for the CLI spec in the runner's process.
//
// Red before the fix: in the runner's process the spec wrote the count on the store's journal directly, so the fence
// refusal never reached the runner's fence; the stale claim went on and committed twice more.
import assert from "node:assert/strict";
import { copyFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { PATH } from "./workspace-conformance.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const { RunStorage } = await import("../dist/store/journal/storage.js");
const { Fenced } = await import("../dist/store/store.js");

const COUNT = "agentrun.archil_call";
const STAND_IN = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));

/** A model gateway that answers every request with one short streamed reply, for the CLI harness's stand-in. */
async function gateway(t) {
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const events = [{ type: "response.output_text.delta", delta: "Answered." }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 2 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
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

for (const [where, held, cli] of [["pi's spec in the runner's process", false, false], ["pi's spec in a run process of its own", true, false], ["the CLI spec (opencode) in the runner's process", false, true]]) {
  test(`a fenced Archil count loses the claim, ${where}: nothing more of it reaches the store`, { timeout: 150_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const control = archilControlFetch();
    const makeDisk = ({ disk: id }) => Object.assign(disk, { id });
    withEnv(t, { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: crypto.randomUUID() });
    if (cli) {
      const standIn = join(await scratch(t), "opencode-stand-in.mjs");
      await copyFile(STAND_IN, standIn);
      withEnv(t, { AGENTRUN_OPENCODE_STANDIN: "1", AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn] }), AGENT_MODEL_BASE_URL: await gateway(t), AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" });
    }
    const seen = fenceAtSecondCount(t);
    const { api } = await serve(t, {
      archil: { makeDisk, control },
      archilControl: { ...control, makeDisk },
      ...(cli ? { faux: undefined } : {}),
      ...(held ? { childRuns: { log: () => {} } } : {}),
      computerForClaim: async (_launch, _store, deps) => {
        await bash(deps.workspace, "echo first");
        await bash(deps.workspace, "echo second");
        await sleep(300);
        await bash(deps.workspace, "echo third").catch(() => undefined);
        return { release: async () => {} };
      },
    });
    assert.equal((await api("POST", "/agents", agent("custody", { tools: [], ...(cli ? { harness: "opencode" } : {}) }))).status, 201);
    const run = await api("POST", "/agents/custody/runs", { input: { content: "Say hello." }, max_cost_usd: 2 });
    await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.ok(seen.stale, "the second count was fenced");
    assert.deepEqual(seen.reachedAfter, [], "the stale claim's later commits are refused by the runner's fence first");
    assert.equal((await api("GET", `/runs/${run.body.run_id}`)).body.status, "completed");
  });
}
