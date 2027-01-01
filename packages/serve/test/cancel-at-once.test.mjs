import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, asOwner, follow, serve, withEnv } from "./support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { KEEP_MS, keptKeyOf, noteUnsaved, readKept, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { sayLost, unsavedRun } from "./workspace-unsaved-run.mjs";
import { saveKeptNow } from "../dist/workspace/kept-save.js";
async function serverFor(t, enabled, options) {
  await serverStoreOnTarget();
  withEnv(t, enabled ? { AGENTRUN_KEEP_UNSAVED_FILES: "1" } : {}, ["AGENTRUN_KEEP_UNSAVED_FILES"]);
  return serve(t, options);
}
async function apiRun(t, options, enabled = true) {
  const server = await serverFor(t, enabled, { runner: false, ...options });
  return { ...server, ...await unsavedRun(t, { target: { store: server.store, clock: { now: Date.now() } } }) };
}
async function failSave(one, turn, runner = "runner-a") {
  one.disk.away = true;
  assert.equal(await one.end(turn ?? await one.turn(runner), undefined, { said: true }), true);
}
async function keeping(t, on) {
  const { api, store } = await serverFor(t, on);
  assert.equal((await api("POST", "/agents", agent("keeper"))).status, 201);
  const started = await api("POST", "/agents/keeper/runs", { input: { content: "Go." }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = started.body.run_id;
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  const { agentId, startedAt, epoch } = await store.runs.get(run);
  assert.equal(await store.runs.copyLostAfterEnd({ runId: run, epoch: epoch - 1 }, { words: "Save pending.", code: "failed", timed_out: false, deadline_ms: 45000, provider: "daytona", at: Date.now() }), true);
  const now = await store.sealedKeys.clock(), row = { provider: "daytona", kind: "sandbox", id: "c1", name: "c1", epoch: epoch - 1, until: now + KEEP_MS, started: startedAt, folder: "sync" };
  await store.settings.put(keptKeyOf(run), row);
  assert.equal(await noteUnsaved(store.settings, { agentId, runId: run, workspace: null, sealed: null }, await readKept(store.settings, run), now), undefined);
  const stays = () => readKept(store.settings, run).then(kept => kept?.id === "c1" && !kept.ending && !kept.ended);
  const cancel = (query = "", headers) => api("POST", `/runs/${run}/cancel${query}`, undefined, headers);
  const read = async () => (await api("GET", `/runs/${run}`)).body;
  return { api, store, run, stays, cancel, read, now, features: async () => (await api("GET", "/capabilities")).body.features, noteKey: unsavedKeepKeyOf(agentId, run) };
}
test("a run whose files are still being saved says so beside its end, and a cancel ends that only where it says at once", { timeout: 120_000 }, async (t) => {
  const at = await keeping(t, true);
  assert.equal((await at.features()).cancel_at_once, true);
  const before = await at.read();
  assert.deepEqual([before.status, before.saving], ["completed", { state: "saving", since: new Date(at.now).toISOString() }]);
  assert.equal((await at.api("GET", "/agents/keeper/runs")).body.data?.some((run) => "saving" in run) ?? false, false, "no list says it");
  await at.cancel();
  assert.equal(await at.stays(), true, "a plain cancel leaves the files to be saved");
  const person = await at.cancel("?at_once=true", { "agentrun-caller": "person-1" });
  assert.deepEqual([person.status, person.body.error.code, person.body.error.fields?.[0]?.field], [403, "forbidden", "at_once"], JSON.stringify(person.body));
  const odd = await at.cancel("?at_once=1");
  assert.deepEqual([odd.status, odd.body.error.fields?.[0]?.field], [422, "at_once"], JSON.stringify(odd.body));
  assert.equal(await at.stays(), true, "a refused one changes nothing");
  const key = { "idempotency-key": "end-1" }, answers = [await at.cancel("?at_once=true", key), await at.cancel("?at_once=true", key)];
  assert.deepEqual(answers.map(({ status }) => status < 300), [true, true], JSON.stringify(answers.map(({ body }) => body)));
  assert.equal(await at.stays(), false);
  const { saving, ...after } = await at.read();
  assert.equal(saving, undefined);
  assert.deepEqual([after.status, after.ended_at, after.cost], [before.status, before.ended_at, before.cost], "the run is as its end left it");
});
test("a server without the switch names no cancel at once, and any cancel there ends a sandbox still kept", { timeout: 120_000 }, async (t) => {
  const at = await keeping(t, false);
  assert.deepEqual([(await at.features()).cancel_at_once, await at.stays()], [false, true]);
  await at.cancel();
  assert.equal(await at.stays(), false);
});
test("a run read with no failed save does not look for a kept sandbox", async (t) => {
  const { viewOverStore } = await import("../dist/store-view.js"), one = await apiRun(t), { store } = one;
  await one.end(await one.turn("runner-a"));
  const reads = t.mock.method(store.settings, "get").mock;
  const view = await viewOverStore(store, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  assert.deepEqual([view.folder_sync_failed, view.saving, reads.calls.filter(call => call.arguments[0] === keptKeyOf("run-1")).length], [undefined, undefined, 0]);
});
for (const http of [false, true]) {
  const through = http ? "API" : "store", fixture = http ? apiRun : unsavedRun;
  test(`${through} reports a save at the cap and keeps the sandbox for a raise`, async (t) => {
    const one = await fixture(t), { got, claim } = await one.turn("runner-a");
    one.disk.away = true;
    one.account.plant.file("/workspace/cap.txt", "work");
    assert.equal((await got.finalSync.sync({ last: true })).ok, false);
    if (!http) await sayLost(one.store, claim, "other");
    await sayLost(one.store, claim);
    assert.equal(await got.park("cap"), true);
    await one.store.release(claim, { state: "parked" });
    one.disk.away = false;
    const saving = async () => http ? (await one.api("GET", "/runs/run-1")).body.saving?.state : (await one.notes()).length ? "saving" : undefined;
    assert.deepEqual([await saving(), await saveKeptNow(one.saves(), "run-1")], ["saving", "saved"]);
    assert.deepEqual([await saving(), one.text("cap.txt"), (await one.row()).id], [undefined, "work", "c1"]);
    if (http) assert.equal((await one.api("GET", "/runs/run-1")).body.folder_sync_failed, undefined);
    else assert.deepEqual((await import("../dist/timeline/index.js")).unlandedOf(await one.entries()).map(n => n.computer), ["other"]);
  });
  test(`${through} message as the save commits takes back the sandbox`, async (t) => {
    const one = await fixture(t);
    await failSave(one);
    one.disk.away = false;
    const write = one.store.runs.folderSavedAfterEnd;
    let sent;
    one.store.runs.folderSavedAfterEnd = async (...args) => {
      const result = await write(...args);
      if (http) sent = await one.api("POST", "/runs/run-1/messages", { content: "Continue." });
      else await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
      return result;
    };
    const result = await saveKeptNow(one.saves(), "run-1");
    if (http) assert.equal(sent?.status, 202, JSON.stringify(sent?.body));
    assert.equal(result, "taken_back");
    const next = await one.pickup();
    assert.equal(one.text("last.txt"), "made up, last\n");
    await one.end(next);
  });
}
test("a 412 cancel through the API leaves the failed save to the runner", async (t) => {
  const one = await apiRun(t), { api, store } = one, turn = await one.turn("runner-a");
  await store.command("run-1", { kind: "steer", body: { text: "Continue.", message_id: "new" } });
  const answer = await api("POST", "/runs/run-1/cancel?at_once=true&last_message_id=none");
  assert.equal(answer.status, 412, JSON.stringify(answer.body));
  assert.deepEqual(await one.notes(), []);
  await failSave(one, turn);
  assert.equal((await one.row()).id, "c1");
});
test("only an admitted message returns a sandbox kept solely for files", async t => {
  const { WebSocket } = await import("ws"), { hookServer } = await import("./trigger-support.mjs");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  let allowed = false;
  const hook = await hookServer(t, (res, sent) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
    sent.kind !== "message_check" ? {} : allowed ? { verdict: "allow" } : { verdict: "refuse", message: "Access ended." })));
  const one = await apiRun(t, { accounts: true, openSetup: true, messageCheck: true, launchHook: { url: hook.url, secret: mintSecret() } });
  const { api, store, url, token } = one, person = asOwner(one);
  await failSave(one);
  const run = "/runs/run-1", computer = run + "/computer", held = "/computers/held/run-1";
  const socket = new WebSocket(url.replace(/^http/, "ws") + "/v2" + run + "/attach/pi", { headers: { authorization: `Bearer ${token}` } });
  t.after(() => socket.terminate());
  const attach = await new Promise((resolve, reject) => socket.once("open", () => resolve(101)).once("unexpected-response", (_, res) => resolve(res.statusCode)).once("error", reject));
  assert.equal(attach, 404);
  for (const [method, params] of [["exec.run", { argv: ["true"] }], ["screen.shot", {}], ["files.read", { path: "/workspace/last.txt" }]]) {
    const answer = await api("POST", computer + "/call", { method, params });
    assert.equal(answer.body.error?.code, "computer_not_live", method);
  }
  const screen = await person("GET", computer);
  assert.equal(screen.body.state, "off", JSON.stringify(screen.body));
  for (const [route, body] of [["ports", { port: 8080 }], ["exec", { argv: ["true"] }], ["call", { method: "hello" }], ["push", {}]])
    assert.equal((await api("POST", held + "/" + route, body)).status, 404, route);
  assert.equal((await person("GET", computer + "/live/v/" + "a".repeat(22))).status, 404);
  assert.equal((await api("GET", run + "/files/last.txt")).status, 404);
  const message = () => person("POST", run + "/messages", { content: "Continue." });
  assert.equal((await message()).body.error?.code, "message_refused");
  assert.deepEqual([(await store.runs.get("run-1")).state, (await one.row()).taking, await store.commands("run-1", 0)], ["ended", undefined, []]);
  allowed = true;
  assert.equal((await message()).status, 202);
  one.disk.away = false;
  await one.end(await one.pickup());
});
test("a stale cancel after a second turn ends leaves its sandbox intact", async t => {
  const one = await apiRun(t);
  await one.end(await one.turn("a"));
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Again", message_id: "new" } });
  await failSave(one, undefined, "b");
  const row = await one.row(), answer = await one.api("POST", "/runs/run-1/cancel?at_once=true&last_message_id=none");
  assert.deepEqual([answer.status, (await one.row())?.ending, (await one.store.settings.get("computer_keep_for:run-1"))?.for], [412, undefined, { files: row.until }]);
});
test("an off server cancels before an enabled runner finishes", async t => {
  const one = await apiRun(t, {}, false), first = await one.turn("a");
  assert.deepEqual([(await one.api("GET", "/capabilities")).body.features.cancel_at_once, (await one.api("POST", "/runs/run-1/cancel")).body.cancel_requested], [false, true]);
  one.disk.away = true;
  assert.equal(await one.end(first, { state: "stopped", outcome: "cancelled" }), false);
  assert.deepEqual(one.account.calls.at(-1), ["delete", "c1"]);
});
test("on an ended run only an immediate cancel refuses an older message with either server setting", async t => {
  const results = [];
  for (const enabled of [false, true]) {
    const one = await apiRun(t, {}, enabled), turn = await one.turn("a");
    await one.store.command("run-1", { kind: "steer", body: { text: "Continue.", message_id: "new" } });
    await failSave(one, turn);
    const send = (verb, extra = "") => one.api("POST", `/runs/run-1/${verb}?last_message_id=none${extra}`);
    const stop = await send("stop"), cancel = await send("cancel"), immediate = await send("cancel", "&at_once=true");
    results.push([stop.status, stop.body.stopped, cancel.status, cancel.body.cancel_requested, cancel.body.already_terminal, immediate.status, immediate.body.error?.details?.last_message_id, (await one.row())?.ending]);
  }
  assert.deepEqual(results, Array(2).fill([200, false, 202, false, true, 412, "new", undefined]));
});

test("an immediate cancel of an ended run needs no keep and expires on reopen", async t => {
  const one = await apiRun(t);
  await failSave(one);
  const { atOnceKey, KEEP_FOR } = await import("../dist/store/store.js");
  const key = atOnceKey("run-1");
  await one.store.settings.remove(KEEP_FOR + "run-1");
  const cancel = query => one.api("POST", "/runs/run-1/cancel" + query);
  assert.equal((await cancel("")).status, 202);
  assert.equal((await one.store.settings.get(key))?.asked, undefined);
  assert.equal((await cancel("?at_once=true")).status, 202);
  assert.equal((await one.store.settings.get(key)).asked, true);
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
  assert.equal(await one.store.settings.get(key), undefined);
});

for (const state of ["running", "parked", "ended"]) test(`stopping at once preempts an unanswered release while ${state}`, { timeout: 30_000 }, async t => {
  const { store, entries, turn } = await unsavedRun(t);
  const { withFolderRelease } = await import("../dist/workspace/release-folder.js");
  const { askAtOnce } = await import("../dist/workspace/computer-kept.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { claim, startedAt } = await turn("runner-a");
  await commitWrites(store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  if (state === "ended") await store.runs.update(claim, { state, outcome: "completed" });
  if (state === "parked") await store.release(claim, { state });
  const runId = claim.runId;
  const waiting = Promise.withResolvers(), save = Promise.withResolvers();
  t.after(() => save.resolve());
  let deleted = false;
  const provider = withFolderRelease({
    async release(ref, how, context) {
      if (context.withoutSave) {
        context.onUnsaved({ code: "stopped_at_once", left: false });
        deleted = true;
      } else {
        waiting.resolve();
        await save.promise;
        context.onSaved();
      }
      return { ok: true };
    },
  }, "fake", store, { runId, startedAt });
  const release = () => provider.release({ id: "box", name: "box" }, "delete");
  const earlier = release();
  await waiting.promise;
  const row = await store.runs.get(runId);
  if (state === "ended") await store.runs.endKeepReasons(row, "cancel", true);
  else for (const [key, value] of Object.entries(askAtOnce(row))) await store.settings.put(key, value);
  await release();
  assert.equal(deleted, true);
  save.resolve();
  await earlier;
  assert.equal(await store.settings.get("folder_unsaved:" + runId), "stopped_at_once");
  assert.deepEqual((await entries()).map(e => [e.kind, e.data.code, e.data.computer]), [["agentrun.folder_sync_failed", "stopped_at_once", "box"]]);
});

for (const [how, get] of [["throws", () => { throw new Error("offline"); }], ["rejects", async () => { throw new Error("offline"); }], ["is missing", undefined]])
  test(`a computer is released with its save when its run's read ${how}`, async () => {
    const { withFolderRelease } = await import("../dist/workspace/release-folder.js");
    const asked = [], logs = [];
    const provider = withFolderRelease({
      async release(ref, how, context) {
        asked.push([ref.id, how, "withoutSave" in context]);
        return { ok: true };
      },
    }, "fake", { runs: { get } }, { runId: "run-1", startedAt: 1 }, { log: line => logs.push(line) });
    assert.deepEqual(await provider.release({ id: "box", name: "box" }, "delete"), { ok: true });
    assert.deepEqual(asked, [["box", "delete", false]]);
    assert.deepEqual(logs, ["run run-1: it could not be read before its computer was released"]);
  });

test("a replacement runner honors the explicit cancel and a plain cancel still saves", async t => {
  const { store, turn } = await unsavedRun(t);
  const { releaseMode } = await import("../dist/workspace/release-folder.js");
  const { askAtOnce } = await import("../dist/workspace/computer-kept.js");
  const { claim } = await turn("runner-a");
  const first = await store.runs.get(claim.runId);
  await store.release(claim, { state: "running" });
  const next = await store.claim(claim.runId, "runner-b", { leaseMs: 60_000 });
  const row = await store.runs.get(claim.runId);
  assert.ok(next.epoch > first.epoch);
  for (const asked of [false, true]) {
    for (const [key, value] of Object.entries(askAtOnce(first, asked))) await store.settings.put(key, value);
    assert.equal(await releaseMode(store, row), asked ? "stopped_at_once" : undefined);
  }
});

test("stopping at once leaves the next message and the file list warned until a real loss is counted", async t => {
  const one = await apiRun(t);
  const { api, store, account } = one;
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { claim, got } = await one.turn("runner-a");
  await commitWrites(store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  account.plant.file("/workspace/new.txt", "after the last save");
  await store.runs.update(claim, { state: "ended", outcome: "completed" });
  const count = async () => (await store.settings.all({ prefix: "folder_unsaved:" })).filter(row => row.value === true).length;
  assert.equal(await count(), 0);
  const remove = account.provider.release;
  account.provider.release = async (ref, how, context) => {
    if (ref.id === "c1") {
      assert.equal(context.withoutSave, true);
      context.onUnsaved({ code: "stopped_at_once", left: false });
    } else {
      assert.equal(context.withoutSave, undefined);
      context.onUnsaved({ code: "refused", left: false });
    }
    return remove(ref, how, context);
  };
  assert.equal((await api("POST", "/runs/run-1/cancel?at_once=true")).status, 202);
  await got.release("ended");
  await store.release(claim);
  assert.equal((await api("POST", "/runs/run-1/messages", { content: "Continue." })).status, 202);
  assert.equal(await store.settings.get("folder_unsaved:run-1"), "stopped_at_once");
  assert.equal(await count(), 0);
  const warning = (await api("GET", "/runs/run-1")).body.folder_sync_failed;
  assert.match(warning.message, /stopped at once/);
  const files = (await api("GET", "/runs/run-1/files")).body;
  assert.deepEqual([files.complete, files.folder_sync_failed], [false, warning]);
  assert.equal((await api("GET", "/runs/run-1/files/new.txt")).status, 404);
  await one.end(await one.turn("runner-b"));
  assert.equal(await count(), 1);
});

test("cancel at once reaches an ended run through the local janitor while its release is still saving", { timeout: 30_000 }, async t => {
  const { startJanitor } = await import("../dist/workspace/computer-janitor.js");
  const { KINDS } = await import("./workspace-kinds-fixture.mjs");
  const { until } = await import("./runner-support.mjs");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const one = await apiRun(t);
  const { store, account, sealKey } = one;
  const { claim, got } = await one.turn("runner-a");
  await commitWrites(store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const janitor = startJanitor({
    store, sealKey, env: {}, log: line => one.log.push(line), everyMs: 60_000,
    computers: { providers: { daytona: () => account.provider }, kinds: KINDS, keyOf: async () => "fake-test-key", launch() {}, launches: () => false },
  });
  t.after(() => janitor.close());
  await janitor.first;
  const saving = Promise.withResolvers(), done = Promise.withResolvers();
  const remove = account.provider.release;
  account.provider.release = async (ref, how, context) => {
    if (!context.withoutSave) {
      saving.resolve();
      await done.promise;
      context.onSaved();
    } else context.onUnsaved({ code: "stopped_at_once", left: false });
    return remove(ref, how, context);
  };
  await store.runs.update(claim, { state: "ended", outcome: "completed" });
  const earlier = got.release("ended");
  try {
    await saving.promise;
    assert.equal((await one.api("POST", "/runs/run-1/cancel?at_once=true")).status, 202);
    await until(async () => await store.settings.get("folder_unsaved:run-1") === "stopped_at_once", "the run to stop at once", 5000, () => one.log);
    assert.deepEqual(account.calls, [["create", "c1"], ["delete", "c1"]]);
  } finally {
    done.resolve();
    await earlier;
  }
  assert.deepEqual((await one.entries()).map(e => [e.kind, e.data.code]), [["agentrun.folder_sync_failed", "stopped_at_once"]]);
});

for (const copy of [true, false]) test(`a sweep during a DELETE ${copy ? "refused for copies leaves the unsaved computer standing" : "ends the computer only after purge"}`, async t => {
  const { PACK_PREFIX } = await import("../dist/store/store.js");
  const { until } = await import("./runner-support.mjs");
  const { openCopyPage } = await import("../dist/workspace/run-copies.js");
  const { folderGoingKey } = await import("../dist/workspace/earlier-folder-row.js");
  const { standingKey, sweepStanding } = await import("../dist/workspace/release-folder.js");
  const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
  const { store, api } = await apiRun(t, { agentDeleteAt: async (step, id) => {
    if (copy && step === "run_made_from_gone") await (await openCopyPage(store.settings, id, { diskId: "dsk-1234567890abcdef", region: "aws-us-east-1", agentId: "agent-1" }, Date.now())).over();
  } });
  const runId = "run-1";
  await store.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  await sayLost(store, claim);
  await store.runs.update(claim, { state: "ended", outcome: "completed" });
  const owner = { runId, startedAt: (await store.runs.get(runId)).startedAt };
  const key = standingKey(owner, "fake", "c1");
  await store.settings.put(key, { ...owner, provider: "fake", id: "c1", since: Date.now(), deadline: Date.now() + 60_000 });
  const writes = t.mock.method(store.runs, "releaseNote");
  const files = new Set(["last.txt"]);
  const releases = [];
  const provider = {
    list: async labels => ({ ok: true, value: [{ ref: { id: "c1", name: "box" }, labels }] }),
    async release(ref, how, context) {
      releases.push([ref.id, how, context.withoutSave]);
      if (!context.withoutSave) return { ok: false, error: { code: "refused", left: true } };
      context.onUnsaved({ code: "stopped_at_once", left: false });
      files.clear();
      return { ok: true };
    },
  };
  // Hold the DELETE at the writer barrier, after the folder closes to imports
  // and before the last check for copies.
  await store.settings.put(PACK_PREFIX + runId, { open: "c1" });
  const writer = "pack_writing:" + runId;
  await store.settings.put(writer, { name: "pending", until: Date.now() + 30_000 });
  const sweep = () => sweepStanding(store, provider, "fake", () => serverIdOf(store), Date.now(), new AbortController().signal);
  const deleting = api("DELETE", "/runs/" + runId);
  try {
    await until(() => store.settings.get(folderGoingKey(runId)), "the folder closed to imports");
    await sweep();
  } finally {
    await store.settings.remove(writer);
  }
  const reply = await deleting;
  if (copy) {
    assert.deepEqual([reply.status, reply.body.error?.code], [409, "run_has_copies"]);
    assert.equal((await store.runs.get(runId)).purgedAt, null);
  } else {
    assert.ok(reply.status < 300, reply.text);
    assert.notEqual((await store.runs.get(runId)).purgedAt, null);
  }
  assert.deepEqual([...files], ["last.txt"]);
  assert.ok(await store.settings.get(key));
  await sweep();
  assert.deepEqual(releases, copy ? [] : [["c1", "delete", true]]);
  assert.deepEqual([...files], copy ? ["last.txt"] : []);
  assert.equal(await store.settings.get("folder_unsaved:" + runId), copy ? true : undefined);
  assert.equal(!!await store.settings.get(key), copy);
  assert.equal(writes.mock.callCount(), 0);
});
