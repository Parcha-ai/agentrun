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
  const stays = async () => {
    const kept = await readKept(store.settings, run);
    return kept?.id === "c1" && !kept.ending && !kept.ended;
  };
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
    one.disk.away = true;
    assert.equal(await one.end(await one.turn("runner-a"), undefined, { said: true }), true);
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
    const next = await one.turn("runner-b");
    assert.equal(next.got.savedBeside, "c1");
    await next.got.finalSync.open();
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
  one.disk.away = true;
  assert.equal(await one.end(turn, undefined, { said: true }), true);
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
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a"), undefined, { said: true }), true);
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
  const next = await one.turn("runner-b");
  assert.equal(next.got.savedBeside, "c1");
  await next.got.finalSync.open();
  await one.end(next);
});
test("a stale cancel after a second turn ends leaves its sandbox intact", async t => {
  const one = await apiRun(t);
  await one.end(await one.turn("a"));
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Again", message_id: "new" } });
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("b"), undefined, { said: true }), true);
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
    one.disk.away = true;
    assert.equal(await one.end(turn, undefined, { said: true }), true);
    const send = (verb, extra = "") => one.api("POST", `/runs/run-1/${verb}?last_message_id=none${extra}`);
    const stop = await send("stop"), cancel = await send("cancel"), immediate = await send("cancel", "&at_once=true");
    results.push([stop.status, stop.body.stopped, cancel.status, cancel.body.cancel_requested, cancel.body.already_terminal, immediate.status, immediate.body.error?.details?.last_message_id, (await one.row())?.ending]);
  }
  assert.deepEqual(results, Array(2).fill([200, false, 202, false, true, 412, "new", undefined]));
});
