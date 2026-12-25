// What ends a start that waits for its run's disk (run-child-host.ts, archil-again.ts firstWriteAgain): the disk answers
// 503 to the run's folder or to its opening message, and the start tries again. A person's stop ends that wait at once
// and the run ends stopped; a runner that closes gives the run back, still running, for the next claim. In neither is a
// process started.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { release, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW, runKey } = await import("../dist/workspace/index.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");

const KEY = Buffer.alloc(32, 7);
const WORK = runKey("agent-1", "run-1");
const DISK = { diskId: "dsk-0000000000000002", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };

/** A runner whose one run's start waits for a disk that answers 503 to every put of `key`. */
async function waitingAt(t, key) {
  const s = await stores();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-first-write-"));
  const spawned = join(dir, "spawned");
  await saveArchilSettings(s.server, DISK);
  await storeAgentDisk(s.server, "agent-1", { diskId: DISK.diskId });
  await s.server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0002"));
  await s.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });

  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  const put = disk.putObject.bind(disk);
  let tries = 0;
  disk.putObject = async (at, body) => {
    if (at !== key) return put(at, body);
    tries++;
    throw Object.assign(new Error("Please reduce your request rate."), { name: "ArchilS3Error", status: 503, code: "SlowDown" });
  };
  const control = archilControlFetch();
  const events = [];
  const lines = [];
  const createLoop = childLoops({
    deps: {
      store: s.runners[0], data: join(dir, "data"), sealKey: KEY, env: {}, makeArchilDisk: () => disk,
      mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, computerForClaim: async () => { throw new Error("no computer here"); },
    },
    isolation: { kind: "process", why: "a test's runner" },
    log: (line) => void lines.push(line),
    subreaper: false,
    tracing: Promise.resolve(undefined),
    argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(spawned)}, "")`],
  });
  const runner = startRunner({ store: s.runners[0], createLoop, name: "r1", pollMs: 50, commandPollMs: 50, drainMs: 0, onEvent: (event) => void events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
    rmSync(dir, { recursive: true, force: true });
  });
  await until(() => tries > 0, "the disk answered 503", 20_000).catch((error) => assert.fail(`${error.message}\n${lines.join("\n")}`));
  return { ...s, runner, events, spawned: () => existsSync(spawned) };
}

for (const [what, key] of [["folder", `${WORK}/`], ["message", `${WORK}/inputs/message.md`]]) {
  test(`a person's stop while the start waits to write the run's ${what} ends the run stopped, with no process started`, { timeout: 60_000 }, async (t) => {
    const { server, events, spawned } = await waitingAt(t, key);
    await sendCommand(server, "run-1", { kind: "stop" });
    await until(() => events.some((event) => event.type === "released"), "the run ended", 5_000);
    assert.deepEqual(events.filter((event) => event.type === "released").map((event) => event.end), ["stopped"]);
    assert.equal((await server.runs.get("run-1")).state, "stopped");
    assert.equal(spawned(), false);
  });

  test(`a runner that closes while the start waits to write the run's ${what} gives the run back, with no process started`, { timeout: 60_000 }, async (t) => {
    const { server, runner, spawned } = await waitingAt(t, key);
    await runner.close();
    const row = await server.runs.get("run-1");
    assert.deepEqual([row.state, row.runner], ["running", null]);
    assert.equal(spawned(), false);
  });
}
