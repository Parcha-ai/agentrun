// A value a run is handed while it works (its operator's GitHub token) is kept sealed with what its launch handed it
// (runner/kept-values.ts): a cut read of the run's files covers it while the run works and after each of its ends, no
// command is handed one that was not kept, and the end erases it with the rest.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { RETIRED_MAX } from "../dist/handed-values.js";
import { runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { readRunFile } from "../dist/run-reads-over-store.js";
import { keepValue, keptValuesSettled } from "../dist/runner/kept-values.js";
import { operatorGithubTokens } from "../dist/runner/operator-github.js";
import { startRunner } from "../dist/runner/runner.js";
import { openRunLaunch, sealRunLaunch } from "../dist/store/seal.js";
import { runKey } from "../dist/workspace/index.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fauxLoops, STEADY_LEASE, sleep } from "./runner-support.mjs";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const TOOL_KEY = "fake-kept-tool-value-0123456789";
const ARCHIL_KEY = "fake-kept-archil-account-key";
const SETTINGS = { region: "aws-us-east-1", s3Url: "https://s3.archil.example" };
const DISK = "dsk-0000000000000fb2";
const ENV = { ARCHIL_API_KEY: ARCHIL_KEY, AGENTRUN_ARCHIL_REGION: SETTINGS.region, AGENTRUN_ARCHIL_S3_URL: SETTINGS.s3Url };
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 50 };
const NOTES = `key ${TOOL_KEY} end\n`;

/** A Mode 2 store with run-1 handed TOOL_KEY, its folder on the Archil fake holding notes.md that names it. `disk.fail`
 *  (a count of list calls to fail), `disk.delayMs` (the next list call held that long) and `disk.readFail` (a count of
 *  reads to fail) stand for an Archil slow or down. */
async function mode2Run(t) {
  const { store, dir, clock } = await storeOn(t);
  await agentWithRevision(store);
  await saveArchilSettings(store, SETTINGS);
  await storeAgentDisk(store, "agent-1", { diskId: DISK });
  const sealKey = randomBytes(32);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Answer." } }, sealed: sealRunLaunch(sealKey, "run-1", { keys: { TOOL_KEY } }) });
  const fake = new FakeArchilDisk();
  const root = runKey("agent-1", "run-1");
  fake.dirs.add(root);
  fake.files.set(`${root}/notes.md`, Buffer.from(NOTES));
  const gate = { fail: 0, delayMs: 0, readFail: 0 };
  const disk = new Proxy(fake, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "getRange") {
        return async (...args) => {
          if (gate.readFail > 0) {
            gate.readFail -= 1;
            throw Object.assign(new Error("not-a-secret-archil-read-down"), { code: "EIO" });
          }
          return value.apply(target, args);
        };
      }
      if (property !== "listPage") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        if (gate.delayMs) {
          const ms = gate.delayMs;
          gate.delayMs = 0;
          await sleep(ms);
        }
        if (gate.fail > 0) {
          gate.fail -= 1;
          throw Object.assign(new Error("not-a-secret-archil-down notes.md"), { code: "EIO" });
        }
        return value.apply(target, args);
      };
    },
  });
  // The server's log of Archil's own words, which the cut read's and the census's workspace say, kept off the test's.
  const options = { data: dir, sealKey, env: ENV, makeDisk: () => disk, log: () => {} };
  return { store, dir, clock, sealKey, gate, disk: fake, options, census: runCensus(store, options) };
}

/** Runs run-1 to its end on a runner under `census` (censusMs `censusMs`), and the runner's events, collected until
 *  `done(events)` holds (5 s at most). `completes`: its loop ends it completed (a journal commit carries its end), else
 *  its loop throws and the runner ends it failed. The runner is closed before it answers. */
async function endRun(t, run, { censusMs, done }) {
  const { store, census } = run;
  const events = [];
  // One faux loop per run across its turns: a continued run's next turn goes on the conversation its first turn rooted.
  const createLoop = (run.loops ??= fauxLoops({ turns: 1 })).createLoop;
  const runner = startRunner({ store, createLoop, name: "runner-a", census, censusMs, onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => runner.close());
  const until = Date.now() + 5_000;
  while (Date.now() < until && !done(events)) await sleep(20);
  assert.ok(done(events), `the events came: ${JSON.stringify(events.map((event) => event.type))}`);
  // Closed once its events are in, so a later runner of the test is the one that claims the run next.
  await runner.close();
  return events;
}

/** Waits for run-1's turn to have ended completed (its state "ended"): the census event comes before the end's write. */
async function turnEnded(run) {
  for (const until = Date.now() + 5_000; Date.now() < until && (await run.store.runs.get("run-1")).state !== "ended"; ) await sleep(20);
  assert.equal((await run.store.runs.get("run-1")).state, "ended", "the turn ended completed");
}

/** A cut read of run-1's `path` (GET /v2/runs/{id}/files/{path}?cut=run), through the route's own reader: [status, text or
 *  error code]. */
async function cutRead({ store, sealKey, options }, path) {
  const deps = {
    withheld: async () => false,
    runWorkspace: (_, runId) => serverRunWorkspace(store, runId, options),
    cutValues: (_, runId) => runCutValues({ serverSecrets: () => [], sealKey }, store, runId),
    runFacts: async () => undefined,
    context: BACKGROUND_CONTEXT,
    sealKey,
  };
  const res = { status: undefined, body: undefined, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  try {
    await readRunFile(store, "run-1", path, { method: "GET" }, res, new URL(`http://server.test/runs/run-1/files/${path}?cut=run`), deps);
    return [res.status, Buffer.from(res.body).toString("utf8")];
  } catch (error) {
    return [error.status ?? 500, error.code];
  }
}


/** Run-1's next turn: what its message hands (`keys`), the files it leaves (`files`) and its end. */
async function nextTurn(t, run, keys, files) {
  await turnEnded(run);
  await run.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } }, { launchSealed: sealRunLaunch(run.sealKey, "run-1", { keys }) });
  for (const [path, text] of Object.entries(files)) run.disk.files.set(`${runKey("agent-1", "run-1")}/${path}`, Buffer.from(text));
  const events = await endRun(t, run, { censusMs: 5_000, done: (events) => events.some((event) => event.type === "census" || event.type === "census-failed") });
  await turnEnded(run);
  return events;
}

const SHAPED = "ghs_" + "Zx9Q".repeat(9);
const SHAPELESS = "fake-handed-midrun-value-0123456789";
const HOUR = 3_600_000;
const sealedOf = async (run) => (await run.store.runs.launchWithCensus("run-1")).sealed;
const heldNow = async (run) => openRunLaunch(run.sealKey, "run-1", await sealedOf(run));

/** `run`'s loops, each start first running `work(turn, claim)`, as a command of the turn would. `park`: the first one
 *  parks the run instead of ending it. */
function working(run, work, { park = false } = {}) {
  const inner = fauxLoops({ turns: 1, park }).createLoop;
  let turn = 0;
  run.loops = {
    createLoop: (...args) => {
      const loop = inner(...args);
      return new Proxy(loop, {
        get: (target, key) =>
          key !== "start"
            ? typeof target[key] === "function"
              ? target[key].bind(target)
              : target[key]
            : async (...given) => {
                turn += 1;
                await work(turn, { runId: "run-1", epoch: Number((await run.store.runs.get("run-1")).epoch) });
                return target.start(...given);
              },
      });
    },
  };
}

const FORMS = {
  "as it is": (token) => token,
  "as git's basic header": (token) => Buffer.from(`x-access-token:${token}`).toString("base64"),
  "in hex": (token) => Buffer.from(token).toString("hex"),
};
for (const [value, token] of Object.entries({ "a token of a known shape": SHAPED, "a value of no known shape": SHAPELESS })) {
  for (const [form, made] of Object.entries(FORMS)) {
    test(`${value}, ${form}: never in a cut read, at work or after either end, and erased at the end`, { timeout: 30_000 }, async (t) => {
      const run = await mode2Run(t);
      const path = (turn) => `out-${turn}.txt`;
      const handed = (turn) => `${token}${turn}`;
      const shows = async (turn) => {
        const [status, text] = await cutRead(run, path(turn));
        assert.ok(status !== 200 || !String(text).includes(made(handed(turn))), `${path(turn)} is cut`);
        return status;
      };
      let first;
      working(run, async (turn, claim) => {
        const tokens = operatorGithubTokens({
          ask: async () => ({ token: handed(turn), expiresAt: Date.now() + HOUR }),
          hold: () => {},
          keep: (one) => keepValue({ store: run.store, sealKey: run.sealKey }, claim, one),
        });
        const { GH_TOKEN } = await tokens.commandEnv({});
        assert.equal(GH_TOKEN, handed(turn));
        run.disk.files.set(`${runKey("agent-1", "run-1")}/${path(turn)}`, Buffer.from(`a ${made(GH_TOKEN)} b\n`));
        // Once an end has counted its files, a run at work shows a file written since only after its next count.
        assert.equal(await shows(turn), turn === 1 ? 200 : 403, "read while the run is at work");
        if (turn === 1) first = (await heldNow(run)).retired;
      });
      await endRun(t, run, { censusMs: 5_000, done: (events) => events.some((event) => event.type === "census") });
      await turnEnded(run);
      assert.deepEqual(first, [handed(1)]);
      assert.equal(await sealedOf(run), null, "the end erased it");
      assert.equal(await shows(1), 200, "read after the first end");
      await nextTurn(t, run, { TOOL_KEY }, {});
      assert.equal(await sealedOf(run), null, "the second end erased it too");
      await shows(1);
      await shows(2);
    });
  }
}

test("two tokens in one turn are both kept, and a claim that takes the run over reads both", async (t) => {
  const run = await mode2Run(t);
  const claim = await run.store.claim("run-1", "runner-a", { leaseMs: 1 });
  const deps = { store: run.store, sealKey: run.sealKey };
  assert.equal(await keepValue(deps, claim, SHAPED), undefined);
  assert.equal(await keepValue(deps, claim, SHAPELESS), undefined);
  const once = await sealedOf(run);
  assert.equal(await keepValue(deps, claim, SHAPED), undefined, "kept already");
  assert.deepEqual(await sealedOf(run), once, "nothing written");
  run.clock.now += 60_000;
  const next = await run.store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.ok(next && next.epoch > claim.epoch, "the lease lapsed");
  const values = await runCutValues({ serverSecrets: () => [], sealKey: run.sealKey }, run.store, "run-1");
  for (const value of [TOOL_KEY, SHAPED, SHAPELESS]) assert.ok(JSON.stringify(values).includes(value));
  assert.equal(await keepValue(deps, claim, "fake-value-of-the-claim-before"), "the claim is lost", "the claim the run moved past");
  assert.equal(JSON.stringify(await heldNow(run)).includes("fake-value-of-the-claim-before"), false);
  assert.equal(await keepValue(deps, next, "fake-value-of-the-claim-now-held"), undefined);
});

test("a message's new key and a value kept at the same time both stand", { timeout: 30_000 }, async (t) => {
  for (let round = 0; round < 8; round += 1) {
    const run = await mode2Run(t);
    const claim = await run.store.claim("run-1", "runner-a", { leaseMs: 60_000 });
    const next = `fake-next-tool-value-${round}-0123456789`;
    const launchSealed = (held) => {
      const before = openRunLaunch(run.sealKey, "run-1", held);
      return sealRunLaunch(run.sealKey, "run-1", { keys: { TOOL_KEY: next }, retired: [...(before.retired ?? []), before.keys.TOOL_KEY] });
    };
    // Each of the two is the first to start in every other round.
    const starts = [
      () => keepValue({ store: run.store, sealKey: run.sealKey }, claim, SHAPELESS).then((why) => assert.equal(why, undefined)),
      () => run.store.command("run-1", { kind: "steer", body: { text: "Go on." } }, { launchSealed }),
    ];
    await Promise.all((round % 2 ? starts.reverse() : starts).map((start) => start()));
    const now = await heldNow(run);
    assert.equal(now.keys.TOOL_KEY, next);
    assert.deepEqual([...now.retired].sort(), [SHAPELESS, TOOL_KEY].sort());
  }
});

test("a value is not kept without a seal key, over secrets that don't open, or by a store that fails", async (t) => {
  const run = await mode2Run(t);
  const claim = await run.store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const { store, sealKey } = run;
  const before = await sealedOf(run);
  assert.equal(await keepValue({ store, sealKey: undefined }, claim, SHAPED), "this runner has no seal key");
  assert.equal(await keepValue({ store, sealKey: randomBytes(32) }, claim, SHAPED), "the run's launch secrets do not open");
  assert.equal(await keepValue({ store: { runs: { keepSealed: async () => { throw new Error("down"); } } }, sealKey }, claim, SHAPED), "the store failed");
  assert.deepEqual(await sealedOf(run), before);
});

test("past the most values a launch keeps, the next token is handed on, the launch says so, and the run's files are withheld", async (t) => {
  const run = await mode2Run(t);
  const claim = await run.store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const { store, sealKey } = run;
  const model = { key: "fake-model-key-0123456789", origin: "https://models.example.invalid" };
  const holds = { model, keys: { TOOL_KEY }, retired: Array.from({ length: RETIRED_MAX }, (_, at) => `fake-kept-value-number-${at}`) };
  await store.runs.keepSealed("run-1", () => sealRunLaunch(sealKey, "run-1", holds), claim.epoch);
  assert.equal(await keepValue({ store, sealKey }, claim, holds.retired[0]), undefined, "one it holds already");
  assert.equal((await heldNow(run)).lost, undefined);
  assert.equal((await cutRead(run, "notes.md"))[0], 200);
  const tokens = operatorGithubTokens({ ask: async () => ({ token: SHAPED, expiresAt: Date.now() + HOUR }), hold: () => {}, keep: (one) => keepValue({ store, sealKey }, claim, one) });
  assert.equal((await tokens.commandEnv({})).GH_TOKEN, SHAPED);
  assert.deepEqual(await heldNow(run), { ...holds, lost: true });
  const once = await sealedOf(run);
  assert.equal(await keepValue({ store, sealKey }, claim, SHAPELESS), undefined);
  assert.deepEqual(await sealedOf(run), once, "nothing more to say");
  const [status, text] = await cutRead(run, "notes.md");
  assert.notEqual(status, 200);
  assert.ok(!String(text).includes(SHAPED));
});

test("a token not kept goes to no command: the next command keeps the same one, and the release revokes it either way", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const answers = ["the store failed", "the store failed", "the claim is lost", undefined];
  const asked = [];
  const revoked = [];
  const tokens = operatorGithubTokens({
    ask: async () => (asked.push(1), { token: SHAPED, expiresAt: Date.now() + HOUR }),
    hold: () => {},
    run: "run-1",
    keep: async () => answers.shift(),
    revoke: async (token) => void revoked.push(token),
  });
  for (let command = 0; command < 3; command += 1) assert.equal((await tokens.commandEnv({})).GH_TOKEN, undefined);
  assert.equal((await tokens.commandEnv({})).GH_TOKEN, SHAPED);
  const lines = warn.mock.calls.map((call) => call.arguments.join(" "));
  assert.equal(lines.length, 2, "one line for each reason");
  for (const [at, why] of ["the store failed", "the claim is lost"].entries()) assert.ok(lines[at].includes(`run run-1: `) && lines[at].includes(why) && !lines[at].includes(SHAPED), lines[at]);
  assert.equal(asked.length, 1);
  await tokens.release();
  assert.deepEqual(revoked, [SHAPED]);

  const never = operatorGithubTokens({ ask: async () => ({ token: SHAPELESS, expiresAt: Date.now() + HOUR }), hold: () => {}, keep: async () => { throw new Error(SHAPELESS); }, revoke: async (token) => void revoked.push(token) });
  assert.equal((await never.commandEnv({})).GH_TOKEN, undefined);
  await never.release();
  assert.deepEqual(revoked, [SHAPED, SHAPELESS]);
  assert.ok(warn.mock.calls.every((call) => !call.arguments.join(" ").includes(SHAPELESS)));
});

test("a run's end waits for a value being kept before it counts the run's files", async () => {
  let written;
  const store = { runs: { keepSealed: () => new Promise((done) => (written = () => done(true))) } };
  const kept = keepValue({ store, sealKey: randomBytes(32) }, { runId: "run-w", epoch: 1 }, SHAPED);
  let settled = false;
  const waiting = keptValuesSettled("run-w").then(() => (settled = true));
  await sleep(20);
  assert.equal(settled, false);
  await keptValuesSettled("run-other");
  written();
  assert.equal(await kept, undefined);
  await waiting;
  await keptValuesSettled("run-w");
});

test("a value is not kept for a run with no launch row", async (t) => {
  const run = await mode2Run(t);
  await run.store.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" });
  const second = await run.store.claim("run-2", "runner-a", { leaseMs: 60_000 });
  assert.equal(await keepValue({ store: run.store, sealKey: run.sealKey }, second, SHAPED), "the claim is lost");
});

for (const [after, wakes] of [["a wake opens", true], ["a person ends", false]]) {
  test(`a paused run that ${after}: its token stays covered while it waits, and is erased at its end`, { timeout: 30_000 }, async (t) => {
    const run = await mode2Run(t);
    const { store, sealKey } = run;
    const file = `${runKey("agent-1", "run-1")}/pushed.md`;
    working(run, async (turn, claim) => {
      if (turn > 1) return;
      const tokens = operatorGithubTokens({ ask: async () => ({ token: SHAPELESS, expiresAt: Date.now() + HOUR }), hold: () => {}, keep: (one) => keepValue({ store, sealKey }, claim, one) });
      const { GH_TOKEN } = await tokens.commandEnv({});
      assert.equal(GH_TOKEN, SHAPELESS);
      run.disk.files.set(file, Buffer.from(`a ${GH_TOKEN} b\n`));
    }, { park: true });
    const runner = startRunner({ store, createLoop: run.loops.createLoop, name: "runner-a", census: run.census, censusMs: 5_000, ...TIMING });
    t.after(() => runner.close());
    const reaches = async (...states) => {
      let row;
      for (const until = Date.now() + 8_000; Date.now() < until; await sleep(20)) {
        row = await store.runs.get("run-1");
        if (states.includes(row.state) && row.runner === null) return row;
      }
      assert.fail(`run-1 is ${row.state}, not ${states.join(" or ")}`);
    };
    const covered = async () => {
      const [status, text] = await cutRead(run, "pushed.md");
      assert.ok(status !== 200 || !String(text).includes(SHAPELESS), "the token is cut");
      return status;
    };
    await reaches("parked");
    assert.deepEqual((await heldNow(run)).retired, [SHAPELESS], "the pause keeps it");
    assert.equal(await covered(), 200);
    await store.command("run-1", wakes ? { kind: "steer", body: { text: "You are awake." } } : { kind: "cancel", body: {} });
    await reaches(...(wakes ? ["ended"] : ["stopped"]));
    assert.equal(await sealedOf(run), null, "the end erased it");
    await covered();
  });
}
