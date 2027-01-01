// The server takes the request over a real store. No runner can take a worker's stop before we count it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WAKE_WORDS, wakeTarget } from "../dist/run-wakes.js";
import { startRowId } from "../dist/team.js";
import { ensureTeamWake, teamWakeId } from "../dist/team-workers.js";
import { openStore } from "../dist/store/index.js";
import { commandState, noteReason, reasonsFor } from "../dist/workspace/command-watch.js";
import { keptKeyOf, readKept, rowOf } from "../dist/workspace/computer-kept.js";
import { agentWithRevision } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

const lead = "run-lead";
const agentId = "agent-1";
const worker = "run-worker";
const start = startRowId(lead, "stock");

async function setup(t, { after, gone, working, commands, keep, race }) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  let serverStore;
  const { api, store } = await serve(t, { runner: false, openStore: async (options) => (serverStore = await openStore(options)) });
  await agentWithRevision(store);
  const run = { agentId, revisionId: "rev-1" };
  await store.runs.create({ ...run, id: lead }, { body: { input: { content: "Start." }, place: { mode: "runner" }, ...(commands ? { command_seconds: 90 } : {}) } });
  const nextAt = Date.now() + 600_000;
  const schedule = (id, target) => store.triggers.create({
    id, name: id, agentId, enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() },
    target, nextAt, catchupWindowS: 0,
  });
  const wake = wakeTarget(lead, { by: "run", reason: "Check." });
  await schedule("waiting", wake);
  const triggers = { command: "command", wake: "own", news: teamWakeId(lead), standing: "standing" };
  if (after.includes("command")) await schedule("command", wakeTarget(lead, { by: "run", reason: "Process finished.", commands: ["1"] }));
  if (after.includes("news")) await ensureTeamWake(store, { runId: lead, agentId });
  if (after.includes("wake")) await schedule("own", wake);
  if (after.includes("standing")) await schedule("standing", { kind: "message_run", run_id: lead, input: { content: WAKE_WORDS } });

  const claim = await store.claim(lead, "runner", { leaseMs: 60_000 });
  const messages = ["person", ...after];
  for (const [index, from] of messages.entries()) {
    // A person or a standing trigger can send the same words. With the row gone only a trigger can be a wake.
    const origin = from === "person" || from === "refused" ? undefined : { kind: "trigger", trigger_id: triggers[from], source: from === "news" ? "run" : "schedule", owner: true };
    const wakeWords = from === "person" || (gone ? from !== "standing" : from === "standing");
    const text = index > 0 && wakeWords ? `${WAKE_WORDS}\n\nCheck.` : "Check.";
    const message = await store.command(lead, { kind: "steer", body: { message_id: `m${index}`, text, origin } });
    await store.take(claim, message.id, from === "refused" ? "refused" : "taken");
  }
  if (gone) assert.equal(await store.triggers.remove(triggers[gone]), true);
  if (!working) await store.runs.update(claim, { state: "ended", outcome: "completed" });
  if (commands || keep) {
    const row = rowOf({
      kind: "sandbox", provider: "daytona", id: "c1", name: "c1", epoch: claim.epoch, until: nextAt,
      ...(commands ? { commands: { owner: "runner", turn: 1, items: [{ id: "2", startedAt: Date.now(), until: nextAt }] } } : {}),
    });
    await store.settings.put(keptKeyOf(lead), row);
    assert.deepEqual(await readKept(store.settings, lead), row);
    if (commands) assert.ok((await commandState(store.settings, lead)).command_running);
    if (keep) assert.ok(await noteReason(store.settings, lead, row, "wake", nextAt));
  }

  await schedule(start, { kind: "start_run", agent_id: agentId, input: {}, team: { lead, name: "stock", revision_id: run.revisionId } });
  await store.triggers.record(start, [{ key: "worker", by: "schedule", nominalAt: Date.now(), status: "sent", attrs: {} }]);
  await store.runs.create({ ...run, id: worker, origin: { key: "worker" }, labels: { started_by: lead, worker: "stock" } });
  // While the server checks the wake, a person opens a new turn on the other connection.
  let arrived;
  if (race) {
    const get = serverStore.triggers.get.bind(serverStore.triggers);
    t.mock.method(serverStore.triggers, "get", async (id) => {
      const row = await get(id);
      if (id === "own" && !arrived) arrived = await store.runs.reopen(lead, { kind: "steer", body: { message_id: "later", text: "Go on." } });
      return row;
    });
  }
  return { api, store, arrived: () => arrived, anotherWake: () => schedule("later", wake), newest: `m${after.length}` };
}

const cases = [
  { name: "a newer message", after: ["person"] },
  { name: "a newer message with a running command", after: ["person"], commands: true },
  { name: "none before a person and a wake", after: ["wake"], last: "none" },
  { name: "a deleted standing trigger", after: ["standing"], gone: "standing" },
  { name: "a refused message named", after: ["refused"], last: "m1", ends: true },
  { name: "a wake after the refused message named", after: ["refused", "wake"], last: "m1", ends: true },
  { name: "a person after the refused message named", after: ["refused", "person"], last: "m1" },
  { name: "only command news and another command running", after: ["command"], commands: true, ends: true },
  { name: "a computer kept for a wake", after: ["wake"], keep: true, ends: true },
  { name: "a person writing while the wake is checked", after: ["wake"], race: true, commands: true },
  { name: "a keyed retry after a refused message, a wake and a later refusal", after: ["refused", "wake", "refused"], last: "m1", ends: true },
  { name: "the newest message named", after: ["person"], last: "m1", ends: true },
  { name: "no condition", after: ["person"], last: null, ends: true },
  { name: "only a wake", after: ["wake"], ends: true },
  { name: "only worker news", after: ["news"], ends: true },
  { name: "a deleted wake", after: ["wake"], gone: "wake", ends: true },
  { name: "deleted worker news", after: ["news"], gone: "news", ends: true },
  { name: "a person between wakes", after: ["wake", "person", "news"] },
  { name: "a standing trigger between wakes", after: ["news", "standing", "wake"] },
  { name: "an unknown message before a wake", after: ["wake"], last: "unknown" },
  { name: "a newer message at work", after: ["person"], working: true },
  { name: "a newer wake at work", after: ["wake"], working: true },
];

for (const verb of ["stop", "cancel"]) {
  for (const scenario of cases) test(`${verb} with ${scenario.name}`, async (t) => {
    const { api, store, newest, anotherWake, arrived } = await setup(t, scenario);
    const { last = "m0", ends = false, working } = scenario;
    const path = `/runs/${lead}/${verb}` + (last === null ? "" : `?last_message_id=${last}`);
    const send = () => api("POST", path, undefined, { "idempotency-key": "end-once" });
    const before = await store.commands(lead, 0);
    const kept = await store.settings.get(keptKeyOf(lead));
    const { status, body } = await send();
    if (working) {
      assert.equal(status, 412, JSON.stringify(body));
      assert.deepEqual(body.error.details, { reason: "newer_message", last_message_id: newest });
    } else {
      assert.equal(status, verb === "stop" ? 200 : 202, JSON.stringify(body));
      assert.equal(body[verb === "stop" ? "stopped" : "cancel_requested"], false);
      if (verb === "cancel") assert.equal(body.already_terminal, true);
      if (!ends) assert.equal(body.wakes_ended, undefined);
      assert.equal((await store.triggers.get("waiting")).enabled, !ends);
      await anotherWake();
      const retry = await send();
      assert.equal((await store.triggers.get("later")).enabled, true);
      assert.equal(retry.headers.get("idempotent-replayed"), "true");
      assert.deepEqual([retry.status, retry.body], [status, body]);
    }
    if (scenario.race) {
      assert.ok(arrived());
      before.push(arrived());
    }
    assert.deepEqual(await store.commands(lead, 0), before);
    if (scenario.commands && ends) assert.equal((await readKept(store.settings, lead)).commands.stop, verb);
    else assert.deepEqual(await store.settings.get(keptKeyOf(lead)), kept);
    if (scenario.keep) assert.deepEqual(await reasonsFor(store.settings, lead, kept), {});
    assert.deepEqual({
      wake: (await store.triggers.get("waiting")).enabled,
      start: (await store.triggers.get(start)).enabled,
      worker: (await store.commands(worker, 0)).map((row) => row.kind),
    }, { wake: !ends, start: !ends, worker: ends ? ["stop"] : [] });
  });
}
