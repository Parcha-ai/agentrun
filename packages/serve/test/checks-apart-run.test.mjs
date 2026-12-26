// Two runs on one runner, their folders on the Archil disk, while one's big file is checked in a process of its own
// (workspace/checks-apart.ts): the other's small file lands and that run ends meanwhile; a big check that is refused
// leaves its run going, told in words that the file was not written, and no request to the model is sent or counted a
// second time for it. Through the runner, its store and pi's spec builder; the disk is a fake, the model a script.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { until } from "./runner-support.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { runUsageOverStore } = await import("../dist/run-usage.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { ARCHIL_API_KEY_ROW, claimComputer, runKey } = await import("../dist/workspace/index.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { heldRedactorOf } = await import("../dist/runner/redact.js");
const { heldCutTime, heldCutMs, HELD_UNSERVED_WORDS } = await import("../dist/workspace/held-files.js");
const { APART_BYTES, apartWith } = await import("../dist/workspace/checks-apart.js");

const SEAL = Buffer.alloc(32, 7);
const DISK = { diskId: "dsk-0000000000000006", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const PI = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
const REAL = { ...apartWith };
after(closeOpenSessions);

/** `scripts` by run id, each run on one runner to its rest. */
async function runs(t, scripts) {
  const dir = mkdtempSync(join(tmpdir(), "checks-apart-run-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  await saveArchilSettings(server, DISK);
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  await server.agents.create({ id: "agent-1", name: "Files" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["write"] } });
  await storeAgentDisk(server, "agent-1", { diskId: DISK.diskId });
  for (const id of Object.keys(scripts)) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: PI });
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  const control = archilControlFetch();
  const requests = Object.fromEntries(Object.keys(scripts).map((id) => [id, []]));
  const events = [];
  const specOf = (claim, row) => {
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin(scripts[claim.runId], requests[claim.runId]) };
    return adapterRunSpecFromLaunch(PI, row, { env: {}, data: dir, journal: (one) => store.journal(one), store, sealKey: SEAL, redact: heldRedactorOf(["not-a-secret-canary-apart-run"], []), routeOf: async () => route, computerForClaim: claimComputer, computerDeps: { kinds: KINDS, providers: {}, log: () => {} }, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } }, claim);
  };
  const runner = startRunner({ store, name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, onEvent: (event) => void events.push(event), createLoop: createAdapterLoop(specOf) });
  t.after(async () => {
    Object.assign(apartWith, REAL);
    heldCutTime.ms = heldCutMs;
    await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const ended = (id) => until(async () => {
    const row = await server.runs.get(id);
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
  }, `${id} ended`, 60_000);
  return { server, disk, requests, events, ended, has: (id, name) => disk.files.has(`${runKey("agent-1", id)}/${name}`) };
}

const big = `${JSON.stringify({ do: "hang" })}\n${"x".repeat(APART_BYTES)}`;
/** What the model was told of its call: the text of the last message of its last request. */
const told = (requests) => JSON.stringify(requests.at(-1).messages.at(-1));

test("while one run's big file is checked, another run on the same runner writes its small file and ends; the big check is then refused, and its run goes on and ends too, each request to the model sent and counted once", { timeout: 120_000 }, async (t) => {
  apartWith.file = () => pathToFileURL(join(import.meta.dirname, "fixtures/check-apart-process.mjs"));
  let pct = 10;
  apartWith.memory = () => ({ usedBytes: pct, limitBytes: 100 });
  const small = "a plain line\n".repeat(8_000);
  const all = await runs(t, {
    "run-big": [{ call: "write", args: { path: "big.txt", content: big } }, { call: "write", args: { path: "after.txt", content: "still here" } }, { say: "done" }],
    "run-small": [{ call: "write", args: { path: "small.txt", content: small } }, { say: "done" }],
  });
  const small_ = await all.ended("run-small");
  assert.equal(small_.state, "ended", small_.summary);
  assert.ok(all.has("run-small", "small.txt"));
  await until(() => all.requests["run-big"].length === 1, "the big run asked its model once");
  assert.equal((await all.server.runs.get("run-big")).state, "running", "its check is still going");

  pct = 85;
  assert.equal((await all.ended("run-big")).state, "ended");
  assert.equal(all.has("run-big", "big.txt"), false, "nothing of the refused file is written");
  assert.ok(all.has("run-big", "after.txt"), "the run's next write lands");
  assert.ok(JSON.stringify(all.requests["run-big"][1].messages.at(-1)).includes(HELD_UNSERVED_WORDS), told(all.requests["run-big"].slice(0, 2)));

  for (const [id, steps] of [["run-big", 3], ["run-small", 2]]) {
    assert.deepEqual(all.requests[id].map((body) => body.messages.filter((message) => message.role === "assistant").length), [...Array(steps).keys()], `${id}: each step asked once`);
    const usage = await runUsageOverStore(all.server, id);
    assert.deepEqual(usage.lines.map((line) => [line.meter, line.requests]), [["tokens", steps]], `${id}: each counted once`);
    assert.equal(all.events.filter((event) => event.type === "claimed" && event.claim?.runId === id).length, 1, `${id}: claimed once`);
  }
});
