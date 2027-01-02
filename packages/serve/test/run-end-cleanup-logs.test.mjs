import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fail, ok, runLabels } from "@parcha/agentrun-computer";
import { ARCHIL_API_KEY_ROW, saveArchilSettings } from "../dist/archil-settings.js";
import { launchBody } from "../dist/run-launch.js";
import { putSealedKey } from "../dist/server-keys.js";
import { startJanitor, sweepServerComputers } from "../dist/workspace/computer-janitor.js";
import { keptKeyOf, readKept } from "../dist/workspace/computer-kept.js";
import { serverIdOf } from "../dist/workspace/agent-computer.js";
import { runEndComputers } from "../dist/workspace/run-end-computers.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const KEY = "pebble/clear+thread";
const DISK = "dsk-1111111111111111";
const RUN = "run-1";
const optionsFor = (provider) => ({ kinds: KINDS, providers: { e2b: async () => provider }, keyOf: async (name) => name === "E2B_API_KEY" ? KEY : undefined });

async function endedRun(store, { browser = false } = {}) {
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", ...(browser ? { tools: ["browser"] } : {}), computer: { kind: "desktop", provider: "e2b" } } });
  await store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" } }) });
  const claim = await store.claim(RUN, "runner", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "stopped", outcome: "stopped" });
  const { startedAt } = await store.runs.get(RUN);
  const server = await serverIdOf(store);
  const info = (id, deadline) => ({ ref: { id, name: id }, labels: runLabels(RUN, claim.epoch, server, startedAt), deadline });
  return { epoch: claim.epoch, startedAt, info };
}

test("run-end logs cut provider credentials and keep their cleanup outcomes", async (t) => {
  const { store, clock } = await storeOn(t);
  const { epoch, startedAt, info } = await endedRun(store, { browser: true });
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "KERNEL_API_KEY", KEY);
  await putSealedKey(store, sealKey, "BROWSERBASE_API_KEY", KEY);
  await putSealedKey(store, sealKey, "BROWSERBASE_PROJECT_ID", "fixture-project");
  await putSealedKey(store, sealKey, ARCHIL_API_KEY_ROW, KEY);
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  await store.settings.put(keptKeyOf(RUN), { provider: "e2b", kind: "desktop", id: "kept", name: "kept", epoch, until: clock.now + 1000, started: startedAt, folder: "archil", disk: DISK });
  const archil = archilControlFetch({
    existing: [{ type: "token", identifier: "tok", nickname: `agentrun:${RUN}:${epoch}`, disk: DISK }],
    answer: ({ method, path }) => method === "DELETE" && path === `/api/disks/${DISK}/users/token`
      ? { status: 500, body: { error: `Mount refused for ${encodeURIComponent(KEY)}.` } } : undefined,
  });
  const deletes = [];
  const computer = {
    id: "e2b",
    capabilities: () => ({}),
    list: async () => ok(deletes.includes("kept") ? [info("old")] : [info("kept"), info("old")]),
    release: async ({ id }) => {
      deletes.push(id);
      if (id === "kept") return ok(undefined);
      return deletes.length === 2 ? fail("unreachable", `Fenced at ${KEY}.`) : fail("refused", `Try again for ${KEY}.`);
    },
  };
  const browserDeletes = [];
  const planeVendor = async (vendor, env) => {
    assert.equal(env.KERNEL_API_KEY, KEY);
    if (vendor === "browserbase") throw new Error(`Plane factory refused for ${KEY}.`);
    return {
      id: vendor,
      capabilities: () => ({}),
      list: async () => ok([info("browser")]),
      release: async ({ id }) => (browserDeletes.push(id), fail("vendor", `Plane refused for ${KEY}.`)),
    };
  };
  const intervalsEnded = [];
  const logs = [];
  const { runs, agents, settings, computerLedger, sealedKeys } = store;
  const computerIntervals = { ended: async (provider, id) => void intervalsEnded.push([provider, id]) };
  const cleanupStore = { runs, agents, settings, computerLedger, sealedKeys, computerIntervals };
  const end = runEndComputers({ store: cleanupStore, computers: optionsFor(computer), env: {}, sealKey, mountControl: { baseUrl: archil.baseUrl, fetch: archil.fetch }, planeVendor, log: (line) => logs.push(line), retryMs: 0 });
  await end({ runId: RUN, epoch, startedAt });
  assert.deepEqual(deletes, ["kept", "old", "old"], "retry by code despite the messages");
  assert.deepEqual(browserDeletes, ["browser"]);
  assert.deepEqual(intervalsEnded, [["e2b", "kept"]]);
  assert.equal((await readKept(store.settings, RUN))?.ending, true);
  assert.equal(archil.requests.filter(({ method }) => method === "DELETE").length, 1);
  await t.test("mount revoke", () => assert.deepEqual(logs.filter((line) => line.includes("mount credential could not be removed")), [
    `run ${RUN} is over and its kept desktop kept is gone, but its mount credential could not be removed (run ${RUN}'s token users tok (Archil refused to remove the run's mount credential (500): Mount refused for [redacted].) were not removed; 0 others were): its row is left ending, and the computer janitor's next pass removes it`,
  ]));
  await t.test("computer retry", () => assert.deepEqual(logs.filter((line) => line.includes("computers could not be let go")), [
    `run ${RUN} is over, but its computers could not be let go: on e2b, the release of run "${RUN}"'s computers below epoch ${epoch + 1} is incomplete: it released none, and could not release old (epoch ${epoch}): Try again for [redacted].`,
  ]));
  await t.test("plane release", () => assert.deepEqual(logs.filter((line) => line.includes("browser sessions on")), [
    `run ${RUN} is over, but its browser sessions on browserbase could not be let go: Plane factory refused for [redacted].`,
    `run ${RUN} is over, but its browser sessions on kernel could not be let go: the release of run "${RUN}"'s computers below epoch ${epoch + 1} is incomplete: it released none, and could not release browser (epoch ${epoch}): Plane refused for [redacted].`,
  ]));
  await t.test("computer construction throws before the release", async (t) => {
    const timeoutMs = 12_345;
    const cut = new AbortController();
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms) => ms === timeoutMs ? cut.signal : timeout(ms));
    const computers = optionsFor(computer);
    computers.providers.e2b = async () => {
      setImmediate(() => cut.abort());
      throw new Error(`Computer factory refused for ${KEY}.`);
    };
    const said = [];
    await runEndComputers({ store: cleanupStore, computers, log: (line) => said.push(line), timeoutMs })({ runId: RUN, epoch, startedAt });
    assert.deepEqual(said, [`run ${RUN} is over, but its computers could not be let go: Computer factory refused for [redacted]. (asked until its bound)`]);
  });
});

test("janitor log redaction preserves the typed outcome and raw repeat decisions", { timeout: 30_000 }, async (t) => {
  const { store, clock } = await storeOn(t);
  const { info } = await endedRun(store);
  let failure = fail("unreachable", `Delete refused for ${KEY}.`);
  let attempts = 0;
  const provider = {
    id: "e2b",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 60_000 }),
    list: async () => ok([info("late", new Date(clock.now - 1))]),
    release: async () => {
      attempts++;
      return failure;
    },
  };
  const deps = { store, computers: optionsFor(provider), env: {}, sealKey: undefined, now: () => clock.now };
  const said = [];
  // A pass still holds the janitor after provider release. Wait for its last store read
  // before advancing the clock or the next tick will correctly skip a busy janitor.
  let copied;
  const copy = store.importKeptLeases;
  t.mock.method(store, "importKeptLeases", (...args) => {
    const page = copy(...args);
    copied?.resolve(page);
    return page;
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const janitor = startJanitor({ ...deps, everyMs: 1, log: (line) => said.push(line) });
  t.after(janitor.close);
  await janitor.first;
  const tick = async () => {
    copied = Promise.withResolvers();
    t.mock.timers.tick(1);
    await copied.promise;
    await new Promise(setImmediate);
  };
  await tick();
  failure = fail("unreachable", `Delete refused for ${encodeURIComponent(KEY)}.`);
  await tick();
  failure = fail("refused", failure.error.message);
  await tick();
  assert.equal(attempts, 4);
  const line = "the computer janitor could not sweep e2b's computers: the sweep deleted none but could not delete late: Delete refused for [redacted].";
  const overdue = "event=computers_overdue provider=e2b computers=1 oldest_seconds=0";
  assert.deepEqual(said.map(text => text.replace(/^at=\S+ /, "")), [overdue, line, overdue, overdue, line, overdue, line],
    "each sweep reports age and a new message or code is logged");

  failure = fail("unreachable", "Delete refused for maintenance.");
  const [sweep] = await sweepServerComputers(deps);
  const expected = fail("unreachable", "the sweep deleted none but could not delete late: Delete refused for maintenance.");
  expected.error.overdue = { computers: 1, oldest: clock.now - 1 };
  assert.deepEqual(sweep.swept, expected, "the typed result carries the provider's code and words and the overdue summary");
});
