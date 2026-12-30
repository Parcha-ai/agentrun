// A start with an earlier run's files (RunCreate `files_from_run`, serve/src/earlier-run.ts, runner/earlier-folder.ts): who
// may name which run, what the refusals say, what the new run's folder and reads hold, and that no agent starts on part of
// a folder. On this machine's folders and on a fake of Archil's disk.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { agent, client, flowAgent, follow, serve, withEnv } from "./support.mjs";

const { earlierRuns } = await import("../dist/earlier-run.js");
const { earlierFolderKey, folderFinished, folderUnmade } = await import("../dist/workspace/earlier-folder-row.js");
const { FILES_FROM_RUN_ANY_FOLDER_FLOOR, FILES_FROM_RUN_FLOOR } = await import("../dist/runner/presence.js");
const { takeEarlierFolder, staysBehind } = await import("../dist/runner/earlier-folder.js");
const { censusCut, censusOf } = await import("../dist/run-census.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { runFolder, runKey } = await import("../dist/workspace/paths.js");
const { keepKept } = await import("../dist/workspace/computer-kept.js");

const input = { content: "Go on." };
const REGION = "aws-us-east-1";
const pauseMs = () => 0;
/** `store` with `by` in place of its own. */
const over = (store, by) => new Proxy(store, { get: (target, name) => name in by ? by[name] : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
const refusal = ({ status, body }) => [status, body.error?.code, body.error?.fields?.[0]?.reason ?? body.error?.details?.reason];

/** A server with agents `one` and `two`. `disk`: its runs' folders are on a fake Archil disk. */
async function world(t, { archil = false, ...options } = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(archil ? { AGENTRUN_ARCHIL_REGION: REGION, ARCHIL_API_KEY: "not-a-secret" } : {}) });
  const control = archilControlFetch({ region: REGION });
  const disk = new FakeArchilDisk();
  disk.pageSize = 1000;
  const makeDisk = ({ disk: id }) => (id === undefined ? disk : Object.assign(disk, { id }));
  const lines = [];
  const server = await serve(t, { runLog: (line) => lines.push(line), ...(archil ? { archilControl: { fetch: control.fetch, makeDisk }, archil: { makeDisk, control: { fetch: control.fetch } } } : {}), ...options });
  for (const id of ["one", "two"]) assert.equal((await server.api("POST", "/agents", agent(id))).status, 201);
  const start = (body = {}, id = "one") => server.api("POST", `/agents/${id}/runs`, { input, ...body });
  /** A run that ended, its folder holding `files` (text by path) and `links`; without a runner it is claimed and ended here. */
  const ended = async (files = {}, { links = {}, body = {}, of = "one" } = {}) => {
    const made = await start(body, of);
    assert.equal(made.status, 202, JSON.stringify(made.body));
    const id = made.body.run_id;
    if (options.runner === false) {
      const claim = await server.store.claim(id, "by-hand");
      await server.store.runs.update(claim, { state: "ended" });
    } else await follow(server.api, id, ["completed"]);
    await lay(id, of, files, links);
    return id;
  };
  const lay = async (id, of, files, links = {}) => {
    if (archil) {
      for (const [path, text] of Object.entries(files)) {
        const key = `${runKey(of, id)}/${path}`;
        await disk.putObject(key, Buffer.from(text));
      }
      if (Object.keys(links).length) await disk.putObject(`${dirname(runKey(of, id))}/sync.json`, Buffer.from(JSON.stringify({ modes: {}, links })));
      return;
    }
    const folder = runFolder(server.data, of, id);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), text);
    }
    for (const [path, target] of Object.entries(links)) await symlink(target, join(folder, path));
  };
  const textOf = async (id, path, of = "one") => archil ? Buffer.from(disk.files.get(`${runKey(of, id)}/${path}`) ?? []).toString() : await readFile(join(runFolder(server.data, of, id), path), "utf8").catch(() => "");
  /** Run `id` claimed by hand, and its claim's step here made with `more` over what the runner has. */
  const claimed = async (id) => {
    const claim = await server.store.claim(id, `by-hand-${randomBytes(2).toString("hex")}`, { leaseMs: 60_000 });
    const launch = readLaunchBody((await server.store.runs.launch(id)).body);
    await mkdir(runFolder(server.data, "one", id), { recursive: true });
    const take = (more = {}, by = claim, options = {}) => takeEarlierFolder({ store: server.store, data: server.data, sealKey: undefined, env: {}, log: (line) => lines.push(line), ...more }, by, "one", launch, undefined, { pauseMs, ...options });
    return { claim, launch, take };
  };
  return { ...server, start, ended, lay, textOf, claimed, disk, lines };
}

for (const archil of [false, true]) {
  test(`${archil ? "on an Archil disk" : "on this machine"}: a run started with an earlier run's files has them all before its agent's first step, and that run is as it was`, async (t) => {
    const { api, start, ended, textOf, store, lines } = await world(t, { archil });
    const files = { "report.md": "the report", "deep/data.csv": "1,2", ".hidden/x": "x", ".learning/look.md": "look", ".agentrun/tmp/t": "t" };
    const first = await ended(files, { links: { "latest": "report.md" } });
    const message = await textOf(first, "inputs/message.md");
    const second = await start({ files_from_run: first, input: { content: "Another message." } });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    const id = second.body.run_id;
    const { rows } = await follow(api, id, ["completed", "failed"]);
    assert.equal((await api("GET", `/runs/${id}`)).body.status, "completed", JSON.stringify(rows));
    for (const path of ["report.md", "deep/data.csv", ".hidden/x"]) assert.equal(await textOf(id, path), files[path], path);
    for (const path of [".learning/look.md", ".agentrun/tmp/t"]) assert.equal(await textOf(id, path), "", `${path} stays behind`);
    assert.match(await textOf(id, "inputs/message.md"), /Another message/);
    assert.equal((await store.settings.get(earlierFolderKey(id))).done, true);
    assert.ok(lines.some((line) => line.includes("runner.earlier_folder")));
    for (const [path, text] of Object.entries(files)) assert.equal(await textOf(first, path), text);
    assert.equal(await textOf(first, "inputs/message.md"), message);

    // Deleting the earlier run takes its own folder and nothing of the other's; then the other way about.
    assert.ok([200, 202, 204].includes((await api("DELETE", `/runs/${first}`)).status));
    assert.equal(await textOf(first, "report.md"), "");
    assert.equal(await textOf(id, "report.md"), "the report");
    const third = (await start({ files_from_run: id })).body.run_id;
    await follow(api, third, ["completed"]);
    assert.ok([200, 202, 204].includes((await api("DELETE", `/runs/${third}`)).status));
    assert.equal(await store.settings.get(earlierFolderKey(third)), undefined);
    assert.equal(await textOf(id, "report.md"), "the report");
  });
}

for (const archil of [false, true]) test(`${archil ? "on an Archil disk" : "on this machine"}: links are links, and a file the start brings gets a free name beside the earlier run's`, async (t) => {
  const { api, start, ended, disk, textOf, baseUrl, token, data } = await world(t, { archil });
  const first = await ended({ "a.txt": "a", "inputs/note.txt": "the earlier note" }, { links: { "to-a": "a.txt" } });
  const made = await api("POST", "/files", { path: "note.txt", size_bytes: 8 });
  assert.ok([200, 201].includes(made.status), JSON.stringify(made.body));
  const put = await fetch(new URL(made.body.upload.url, baseUrl), { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: "new note" });
  assert.ok(put.ok, await put.text());
  const second = await start({ files_from_run: first, file_ids: [made.body.file.file_id] });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const id = second.body.run_id;
  await follow(api, id, ["completed"]);
  assert.equal(archil ? disk.links.get(`${runKey("one", id)}/to-a`) : await readlink(join(runFolder(data, "one", id), "to-a")), "a.txt", "on the disk itself");
  assert.equal(await textOf(id, "inputs/note.txt"), "the earlier note");
  assert.equal(await textOf(id, "inputs/note-2.txt"), "new note");
});

test("an earlier run whose last files may be missing is taken, and the start's answer says so, its repeat too, and so does a start from the run it made", async (t) => {
  const { api, start, ended, store } = await world(t);
  const whole = await ended({ "a.txt": "a" });
  const first = await ended({ "a.txt": "a" });
  const words = "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder.";
  const { epoch } = await store.runs.get(first);
  assert.equal(await store.runs.copyLostAfterEnd({ runId: first, epoch: epoch - 1 }, { words, code: "failed", timed_out: false, deadline_ms: 1, provider: "e2b", at: Date.now() }), true);
  assert.equal((await api("GET", `/runs/${first}`)).body.folder_sync_failed.message, words);
  const said = (answer) => (assert.equal(answer.status, 202, JSON.stringify(answer.body)), (answer.body.warnings ?? []).map(({ field, reason }) => [field, reason]));
  const missing = [["files_from_run", "files_may_be_missing"]];
  const send = () => api("POST", "/agents/one/runs", { input, files_from_run: first }, { "idempotency-key": "again-1" });
  const second = await send();
  assert.deepEqual(said(second), missing);
  assert.match(second.body.warnings[0].message, new RegExp(first));
  assert.deepEqual(said(await send()), missing);
  assert.equal((await follow(api, second.body.run_id, ["completed"])).last.status, "completed");
  assert.equal((await api("GET", `/runs/${second.body.run_id}`)).body.warnings, undefined, "a start's answer alone");
  const [third, other] = [await start({ files_from_run: second.body.run_id }), await start({ files_from_run: whole })];
  assert.deepEqual([said(third), said(other)], [missing, []]);
  for (const { body } of [third, other]) await follow(api, body.run_id, ["completed"]);
});

test("a run in a process of its own: the files are there before the process starts", async (t) => {
  const { api, start, ended, textOf, store } = await world(t, { childRuns: {} });
  const first = await ended({ "report.md": "the report" });
  const id = (await start({ files_from_run: first })).body.run_id;
  await follow(api, id, ["completed"]);
  assert.equal(await textOf(id, "report.md"), "the report");
  assert.equal((await store.settings.get(earlierFolderKey(id))).done, true);
});

test("on a disk that runs no command, the links are left for the first computer that mounts the folder, and the run's row says so", async (t) => {
  const { store, claimed, start, ended } = await world(t, { runner: false });
  const first = await ended();
  const id = (await start({ files_from_run: first })).body.run_id;
  const { claim, launch } = await claimed(id);
  const disk = new FakeArchilDisk();
  Object.assign(disk, { pageSize: 1000, noExec: true });
  await disk.putObject(`${runKey("one", first)}/a.txt`, Buffer.from("a"));
  await disk.putObject(`${dirname(runKey("one", first))}/sync.json`, Buffer.from(JSON.stringify({ modes: {}, links: { go: "a.txt" } })));
  const region = "gcp-us-central1";
  await store.settings.put("archil.agent.one", { diskId: "dsk-00000000000fa4e0", region });
  await takeEarlierFolder({ store, data: "", sealKey: undefined, env: { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: "not-a-secret" }, makeArchilDisk: () => disk }, claim, "one", launch, { disk, region }, { pauseMs });
  assert.deepEqual([folderFinished, folderUnmade].map((said) => said({ done: true, unmade: false })), [true, false]);
  assert.equal(folderUnmade(await store.settings.get(earlierFolderKey(id))), true);
  assert.equal(disk.calls.some((call) => call.op === "exec"), false);
  assert.deepEqual(JSON.parse(Buffer.from(disk.files.get(`${dirname(runKey("one", id))}/sync.json`)).toString()).links, { go: "a.txt" });
});

test("only a server token names a run, and one that is not there, another agent's or another workspace's gets one and the same answer", async (t) => {
  const { api, start, ended, baseUrl, token } = await world(t, { runner: false, tokens: [{ id: "host", token: `not-a-secret-${"0".repeat(24)}` }], accounts: true });
  const theirs = await ended({}, { of: "two" });
  const mine = await ended();
  const answers = [];
  for (const id of [theirs, "0199f000-0000-7000-8000-000000000000"]) answers.push(await start({ files_from_run: id }));
  for (const answer of answers) assert.deepEqual(refusal(answer), [422, "input_invalid", "not_found"]);
  assert.equal(...answers.map((answer, n) => JSON.stringify(answer.body.error.fields).replace([theirs, "0199f000-0000-7000-8000-000000000000"][n], "ID")));
  assert.deepEqual(refusal(await start({ files_from_run: 7 })), [422, "input_invalid", "wrong_type"]);
  assert.equal((await start({ files_from_run: mine })).status, 202);
  const key = await client(baseUrl, token, { owner: true })("POST", "/settings/api-keys", { name: "member" });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  {
    const refused = await client(baseUrl, key.body.api_key)("POST", "/agents/one/runs", { input, files_from_run: mine });
    assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.details], [403, "forbidden", { reason: "server_token_only", field: "files_from_run" }]);
    for (const [path, field, body] of [["/agents/one/runs", "same_conversation", { input, same_conversation: true }], [`/runs/${mine}/messages`, "cover", { content: "Go on.", cover: [] }], [`/runs/${mine}/messages`, "earlier_turns", { content: "Go on.", earlier_turns: "none_valid" }]]) {
      const alone = await client(baseUrl, key.body.api_key)("POST", path, body);
      assert.deepEqual([alone.status, alone.body.error.code, alone.body.error.details], [403, "forbidden", { reason: "server_token_only", field }], field);
    }
  }
});

test("another workspace's run is not found, whoever asks", async (t) => {
  const { store, ended } = await world(t, { runner: false });
  const run = await ended();
  const over = (target, more) => new Proxy(target, { get: (own, name) => name in more ? more[name] : typeof own[name] === "function" ? own[name].bind(own) : own[name] });
  const named = (ofRun, ofAgent, outOfScope = false) => earlierRuns({
    store: over(store, { runs: over(store.runs, { workspace: async () => ofRun }), agents: over(store.agents, { workspace: async () => ofAgent }) }), sealKey: undefined, outOfScope: async () => outOfScope,
  }).named("one", run);
  assert.equal((await named("w1", "w1")).run, run);
  for (const [ofRun, ofAgent, out] of [["w1", "w2"], ["w1", null], [null, "w1"], ["w1", "w1", true]]) await assert.rejects(named(ofRun, ofAgent, out), (error) => error.extra.fields[0].reason === "not_found");
});

test("a run that has not ended, one whose computer is still kept and one that never began are refused in words, and nothing starts", async (t) => {
  const { api, start, ended, store } = await world(t, { runner: false });
  const queued = (await start()).body.run_id;
  assert.deepEqual(refusal(await start({ files_from_run: queued })), [409, "agent_not_runnable", "earlier_run_busy"]);
  const claim = await store.claim(queued, "by-hand");
  const busy = await start({ files_from_run: queued });
  assert.deepEqual(refusal(busy), [409, "agent_not_runnable", "earlier_run_busy"]);
  assert.equal(busy.body.error.retryable, true);
  await store.runs.update(claim, { state: "ended" });
  await keepKept(store.settings, queued, { provider: "e2b", kind: "sandbox", id: "box", name: "box", epoch: claim.epoch, until: Date.now() + 60_000, folder: "sync" }, { runners: store.runners });
  assert.deepEqual(refusal(await start({ files_from_run: queued })), [409, "agent_not_runnable", "earlier_run_saving"]);
  const whole = await ended();
  const part = (await start({ files_from_run: whole })).body.run_id;
  await store.runs.update(await store.claim(part, "by-hand"), { state: "failed", error: { code: "run_failed", message: "x" } });
  assert.deepEqual(refusal(await start({ files_from_run: part })), [409, "agent_not_runnable", "earlier_run_no_folder"]);
  assert.equal((await api("GET", "/runs")).body.runs.length, 3);
});

test("a run that can't be exported can't be started from, by what it was given or by its mark alone, and nothing starts", async (t) => {
  const { api, start, ended, store } = await world(t, { runner: false });
  const given = { location: { latitude: 52.52, longitude: 13.4, accuracy_m: 1000, at: "2026-12-28T14:03:00Z" }, contact: { name: "Ada Example" }, free_times: { free: [] } };
  const named = (from, by) => earlierRuns({ store: over(store, by), sealKey: undefined, outOfScope: async () => false }).named("one", from);
  for (const kind of Object.keys(given)) {
    const first = await ended({ "a.txt": "a" });
    assert.equal((await named(first, {})).run, first, "as every other before");
    // By its messages alone, with no mark.
    await assert.rejects(named(first, { commands: async () => [{ body: { answers: [{ question: 0, given: given[kind] }] } }] }), (error) => error.extra.details.reason === "earlier_run_not_exportable", kind);
    // Where that can't be read, it is not taken.
    await assert.rejects(named(first, { commands: async () => { throw new Error("no store"); } }), /no store/);
    // By its mark alone: a run of its team was given it, or the message is gone.
    await store.settings.put(`run_holds_place:${first}`, kind);
    const runs = (await api("GET", "/runs")).body.runs.length;
    const answer = await start({ files_from_run: first });
    assert.deepEqual(refusal(answer), [409, "agent_not_runnable", "earlier_run_not_exportable"], kind);
    assert.notEqual(answer.body.error.retryable, true);
    assert.equal((await api("GET", "/runs")).body.runs.length, runs);
  }
});

test("an earlier run that can't be exported any more once the start is on its way: nothing is copied before, a copy in the middle is not finished, and the new run can't be exported either", async (t) => {
  const { api, start, ended, store, claimed, data } = await world(t, { runner: false });
  for (const during of [false, true]) {
    const first = await ended({ "a.txt": "a" });
    const id = (await start({ files_from_run: first })).body.run_id;
    const { take, claim } = await claimed(id);
    // In the middle it goes on too, so what it writes from then on may be copied before that is seen.
    const mark = async () => {
      await store.settings.put(`run_holds_place:${first}`, "location");
      if (during) assert.ok((await api("POST", `/runs/${first}/messages`, { content: "More." })).status < 300);
    };
    if (!during) await mark();
    const settings = new Proxy(store.settings, { get: (target, name) => name === "putIfAbsent" ? async (...args) => { const held = await target.putIfAbsent(...args); await mark(); return held; } : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
    await assert.rejects(take(during ? { store: over(store, { settings }) } : {}), /that run can't be exported, so no run can be started from it\. Its agent was not started/);
    assert.notEqual((await store.settings.get(earlierFolderKey(id)))?.done, true);
    if (!during) assert.equal(existsSync(join(runFolder(data, "one", id), "a.txt")), false);
    await store.runs.update(claim, { state: "failed", error: { code: "run_failed", message: "x" } });
    const shared = await api("GET", `/runs/${id}/export`);
    assert.deepEqual([shared.status, shared.body.error?.code], [409, "not_exportable"], JSON.stringify(shared.body));
    assert.deepEqual(refusal(await start({ files_from_run: id })), [409, "agent_not_runnable", "earlier_run_no_folder"]);
  }
});

test("a run whose copy never came to its end can't be exported, whatever became of the earlier run; one that has all its files is exported", async (t) => {
  const { api, start, ended, store, claimed } = await world(t, { runner: false });
  const exported = async (id) => { const { status, body } = await api("GET", `/runs/${id}/export`); return [status, body.error?.code, body.error?.details?.reason]; };
  // The run's view says the same word, before its end too.
  const said = async (id) => (await api("GET", `/runs/${id}`)).body.not_exportable;
  for (const meanwhile of ["nothing", "marked", "deleted"]) {
    const first = await ended({ "a.txt": "a", "b.txt": "b" });
    const id = (await start({ files_from_run: first })).body.run_id;
    assert.equal(await said(id), "files_incomplete", "not yet");
    const { take, claim } = await claimed(id);
    // Stopped once its copy was begun, as a person's stop or a runner that is killed does.
    const stop = new AbortController();
    const settings = over(store.settings, { putIfAbsent: async (...args) => { const held = await store.settings.putIfAbsent(...args); stop.abort(new Error("stopped")); return held; } });
    await assert.rejects(take({ store: over(store, { settings }) }, claim, { signal: stop.signal }), meanwhile);
    const row = await store.settings.get(earlierFolderKey(id));
    assert.ok(row !== undefined && !folderFinished(row), meanwhile);
    if (meanwhile === "marked") await store.settings.put(`run_holds_place:${first}`, "location");
    if (meanwhile === "deleted") assert.equal((await api("DELETE", `/runs/${first}`)).status, 204);
    await store.runs.update(claim, { state: "failed", error: { code: "run_failed", message: "x" } });
    assert.equal(await said(id), "files_incomplete", meanwhile);
    assert.deepEqual(await exported(id), [409, "not_exportable", "files_incomplete"], meanwhile);
    assert.deepEqual(refusal(await start({ files_from_run: id })), [409, "agent_not_runnable", "earlier_run_no_folder"], meanwhile);
  }
  const whole = await ended({ "a.txt": "a" });
  const next = (await start({ files_from_run: whole })).body.run_id;
  const { take, claim } = await claimed(next);
  await take();
  assert.equal(await said(next), undefined, "its copy is done, the run is not");
  await store.runs.update(claim, { state: "ended" });
  assert.deepEqual([await said(next), ...(await exported(next))], [undefined, 200, undefined, undefined]);
  // One with files of its own alone, as ever.
  assert.deepEqual([await said(whole), ...(await exported(whole))], [undefined, 200, undefined, undefined]);
  // What a person gave comes first, in both.
  const both = (await start({ files_from_run: whole })).body.run_id;
  await store.settings.put(`run_holds_place:${both}`, "location");
  const ends = await claimed(both);
  await store.runs.update(ends.claim, { state: "failed", error: { code: "run_failed", message: "x" } });
  assert.deepEqual([await said(both), (await exported(both))[2]], ["location", "location"]);
  assert.equal((await api("GET", "/capabilities")).body.features.run_files_incomplete, true);
});

for (const state of ["ended", "failed"]) test(`files checked as read, 38, ${state}`, async (t) => {
  const { start, store, claimed, lay, textOf } = await world(t, { runner: false });
  const files = { "report.md": "half a report", "deep/data.csv": "1,2" };
  const first = (await start()).body.run_id;
  const { claim } = await claimed(first);
  await lay(first, "one", files);
  await store.runs.update(claim, state === "failed" ? { state, error: { code: "run_failed", message: "x" } } : { state });
  const second = await start({ files_from_run: first });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  await (await claimed(second.body.run_id)).take();
  for (const run of [first, second.body.run_id]) for (const [path, text] of Object.entries(files)) assert.equal(await textOf(run, path), text, path);
  assert.equal((await store.settings.get(earlierFolderKey(second.body.run_id))).done, true);
});

test("files checked as read, 39", async (t) => {
  const { start, store } = await world(t, { runner: false });
  const { body } = await store.runs.launch((await start()).body.run_id);
  const id = "run-counted-after";
  const sealed = Uint8Array.from([1, 2, 3]);
  await store.runs.create({ id, agentId: "one", revisionId: (await store.agents.get("one")).currentRevision }, { body, sealed });
  const claim = await store.claim(id, "by-hand");
  const census = (more) => JSON.stringify({ v: 1, files: {}, partial: true, ...more });
  const going = census({ later: Date.now() + 60_000 });
  await store.runs.update(claim, { state: "ended", census: { json: going, sealed } });
  const early = await start({ files_from_run: id });
  assert.deepEqual(refusal(early), [409, "agent_not_runnable", "earlier_run_saving"]);
  assert.equal(early.body.error.retryable, true);
  assert.equal(await store.runs.recensus(id, census(), { json: going, sealed, follows: true }), "written");
  const made = await start({ files_from_run: id });
  assert.equal(made.status, 202, JSON.stringify(made.body));
  assert.equal((await store.runs.launchWithCensus(made.body.run_id)).census, census());
});

test("a deleted run is not found, and one whose DELETE stopped part way has no folder to take", async (t) => {
  const { api, start, ended, store, data } = await world(t, { runner: false });
  const gone = await ended({ "a.txt": "a" });
  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.deepEqual(refusal(await start({ files_from_run: gone })), [422, "input_invalid", "not_found"]);
  assert.equal(await store.settings.get(`run_folder_going:${gone}`), undefined);
  const half = await ended({ "a.txt": "a", "shut/b.txt": "b" });
  // A folder that can't be removed: the DELETE says so and leaves the run, with what it could not remove.
  const beside = dirname(runFolder(data, "one", half));
  await chmod(dirname(beside), 0o500);
  t.after(() => chmod(dirname(beside), 0o700));
  assert.equal((await api("DELETE", `/runs/${half}`)).status, 503);
  await chmod(dirname(beside), 0o700);
  assert.deepEqual(refusal(await start({ files_from_run: half })), [409, "agent_not_runnable", "earlier_run_no_folder"]);
  assert.equal((await api("DELETE", `/runs/${half}`)).status, 204);
  assert.equal(await store.settings.get(`run_folder_going:${half}`), undefined);
});

test("a workflow and a run on another kind of folder take no files", async (t) => {
  const { api, ended, start } = await world(t, { runner: false });
  const first = await ended();
  assert.deepEqual(refusal(await start({ files_from_run: first, pane: "claude" })).slice(0, 2), [422, "input_invalid"]);
  assert.equal((await api("POST", "/agents", flowAgent("flow"))).status, 201);
  assert.deepEqual(refusal(await api("POST", "/agents/flow/runs", { input: {}, files_from_run: first }))[0], 422);
});

test("while an earlier runner is there the start is 503, nothing is made, and features.files_from_run is false", async (t) => {
  const { api, start, ended, store } = await world(t, { runner: false });
  const first = await ended();
  assert.equal((await api("GET", "/capabilities")).body.features.files_from_run, true);
  await store.runners.put({ runner: "old", incarnation: "old-1", refused: null, host: null, port: null, seenAt: Date.now(), version: "0.1.0-beta.1000", slots: 1 });
  assert.notEqual(FILES_FROM_RUN_FLOOR, "0.1.0-beta.1000");
  assert.equal((await api("GET", "/capabilities")).body.features.files_from_run, false);
  assert.deepEqual(refusal(await start({ files_from_run: first })).slice(0, 2), [503, "unavailable"]);
  assert.equal((await api("GET", "/runs")).body.runs.length, 1);
});

test("files checked as read, 40", async (t) => {
  const { api, store } = await world(t, { runner: false });
  const features = async () => (({ files_from_run, files_from_run_any_folder }) => [files_from_run, files_from_run_any_folder])((await api("GET", "/capabilities")).body.features);
  const runner = (version) => store.runners.put({ runner: "other", incarnation: "other-1", refused: null, host: null, port: null, seenAt: Date.now(), version, slots: 1 });
  assert.deepEqual(await features(), [true, true]);
  await runner(FILES_FROM_RUN_FLOOR);
  assert.deepEqual(await features(), [true, false]);
  await runner("0.1.0-beta.1000");
  assert.deepEqual(await features(), [false, false]);
  await runner(FILES_FROM_RUN_ANY_FOLDER_FLOOR);
  assert.deepEqual(await features(), [true, true]);
});

test("a start repeated under its key is answered its run while an earlier runner is there; one refused for that runner starts under the same key once it is gone", async (t) => {
  const { api, ended, store } = await world(t, { runner: false });
  const first = await ended();
  const send = (key) => api("POST", "/agents/one/runs", { input, files_from_run: first }, { "Idempotency-Key": key });
  const made = await send("made");
  assert.equal(made.status, 202);
  await store.runners.put({ runner: "old", incarnation: "old-1", refused: null, host: null, port: null, seenAt: Date.now(), version: "0.1.0-beta.1000", slots: 1 });
  const again = await send("made");
  assert.deepEqual([again.status, again.body.run_id], [202, made.body.run_id]);
  assert.deepEqual(refusal(await send("refused")).slice(0, 2), [503, "unavailable"]);
  await store.runners.remove("old", "old-1");
  const later = await send("refused");
  assert.equal(later.status, 202);
  assert.notEqual(later.body.run_id, made.body.run_id);
  assert.equal((await api("GET", "/runs")).body.runs.length, 3);
});

test("a runner that dies in the middle leaves no mark: the next claim copies again from the start and keeps the start's own files", async (t) => {
  const { start, ended, store, claimed, textOf, data, lines } = await world(t, { runner: false });
  const first = await ended({ "a.txt": "a", "b.txt": "b" });
  const id = (await start({ files_from_run: first })).body.run_id;
  const one = await claimed(id);
  const dying = over(store, { settings: new Proxy(store.settings, { get: (target, name) => name === "replaceIf" ? async () => { throw new Error("died"); } : typeof target[name] === "function" ? target[name].bind(target) : target[name] }) });
  await assert.rejects(one.take({ store: dying }), /died/);
  assert.equal((await store.settings.get(earlierFolderKey(id))).done, undefined);
  const folder = runFolder(data, "one", id);
  await writeFile(join(folder, "a.txt"), "half");
  await writeFile(join(folder, "left.part"), "x");
  await store.release(one.claim, { state: "queued" });
  const two = await claimed(id);
  assert.deepEqual(lines.filter((line) => line.includes("earlier_folder_again")), []);
  // The claim that was lost can finish nothing any more.
  await assert.rejects(one.take(), /no longer (holds|the run's)/);
  await two.take();
  const again = lines.filter((line) => line.includes("earlier_folder_again"));
  assert.equal(again.length, 1);
  assert.match(again[0], new RegExp(`run=${id} try=2 files=2 bytes=2`));
  assert.equal(await textOf(id, "a.txt"), "a");
  assert.equal(existsSync(join(folder, "left.part")), false);
  assert.equal((await store.settings.get(earlierFolderKey(id))).done, true);
  // Done once: what the run changes is not copied over by a later claim.
  await writeFile(join(folder, "a.txt"), "the run's");
  await two.take();
  assert.equal(await textOf(id, "a.txt"), "the run's");
});

test("an earlier run deleted, or gone on, before or while its folder is copied fails the copy in words and leaves no mark", async (t) => {
  const { api, start, ended, store, claimed } = await world(t, { runner: false });
  for (const during of [false, true]) for (const deleted of [true, false]) {
    const first = await ended({ "a.txt": "a" });
    const id = (await start({ files_from_run: first })).body.run_id;
    const { take, claim } = await claimed(id);
    const moves = async () => {
      if (deleted) assert.ok((await api("DELETE", `/runs/${first}`)).status < 300);
      else {
        assert.ok((await api("POST", `/runs/${first}/messages`, { content: "More." })).status < 300);
      }
    };
    if (!during) await moves();
    const settings = new Proxy(store.settings, { get: (target, name) => name === "putIfAbsent" ? async (...args) => { const held = await target.putIfAbsent(...args); await moves(); return held; } : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
    await assert.rejects(take(during ? { store: over(store, { settings }) } : {}), deleted ? /that run was deleted\. Its agent was not started/ : /went on after this one was started\. Its agent was not started/);
    assert.notEqual((await store.settings.get(earlierFolderKey(id)))?.done, true);
    await store.runs.update(claim, { state: "failed", error: { code: "run_failed", message: "x" } });
  }
});

test("a copy that can't be finished fails the run in words, and its agent takes no step", async (t) => {
  const { api, start, ended, data } = await world(t);
  const first = await ended({ "shut.txt": "s" });
  await chmod(join(runFolder(data, "one", first), "shut.txt"), 0o000);
  const id = (await start({ files_from_run: first })).body.run_id;
  await follow(api, id, ["failed"]);
  const { body } = await api("GET", `/runs/${id}`);
  assert.match(JSON.stringify(body.error), /could not all be copied.*Its agent was not started/);
  assert.equal(body.usage?.model_requests ?? body.usage?.requests ?? 0, 0);
  assert.equal((await stat(runFolder(data, "one", first))).isDirectory(), true);
});

test("what cuts the earlier run's files cuts them in the new run from its first read, and after the earlier run is deleted", async (t) => {
  const { api, start, ended, store, lay, claimed, baseUrl, token } = await world(t, { runner: false });
  // Known as a secret by the words beside it in the message; the file has the value alone.
  const secret = "Zq7Kx9Lm2Np4Rt6V";
  const first = await ended({}, { body: { input: { content: `password=${secret} for later.` } } });
  await lay(first, "one", { "note.txt": `value ${secret} end` });
  const cut = async (id) => (await fetch(new URL(`/v2/runs/${id}/files/note.txt?cut=run`, baseUrl), { headers: { authorization: `Bearer ${token}` } })).text();
  assert.equal((await cut(first)).includes(secret), false, "the earlier run's own read");
  const id = (await start({ files_from_run: first })).body.run_id;
  const { take } = await claimed(id);
  await take();
  assert.equal((await cut(id)).includes(secret), false);
  assert.match(await cut(id), /^value /);
  assert.ok((await api("DELETE", `/runs/${first}`)).status < 300);
  assert.equal((await cut(id)).includes(secret), false, "after the earlier run is gone");
  assert.equal(JSON.stringify((await store.runs.launch(id)).body).includes(secret), false, "never in the launch's body");
});

test("files checked as read, 41", async (t) => {
  const { start, ended, store, lay, claimed, data, baseUrl, token } = await world(t, { runner: false });
  const secret = "Zq7Kx9Lm2Np4Rt6V";
  const get = async (id, path) => {
    const res = await fetch(new URL(`/v2/runs/${id}/files/${path}`, baseUrl), { headers: { authorization: `Bearer ${token}` } });
    return [res.status, await res.text()];
  };
  const from = async (mark) => {
    const first = await ended({}, { body: { input: { content: `password=${secret} for later.` } } });
    if (mark) await store.settings.put(`run-folder:${first}`, { by: mark });
    await lay(first, "one", { "note.txt": `value ${secret} end`, "holds.bin": `\u0000${secret}`, "clean.bin": "\u0000 1" });
    const spill = join(dirname(runFolder(data, "one", first)), "exec-out");
    await mkdir(spill, { recursive: true });
    await writeFile(join(spill, "x.out"), secret);
    const id = (await start({ files_from_run: first })).body.run_id;
    const { take } = await claimed(id);
    await store.settings.put(`run-folder:${id}`, { by: "none" });
    await take();
    assert.equal(existsSync(join(dirname(runFolder(data, "one", id)), "exec-out")), false);
    return id;
  };
  for (const mark of ["computer", "exec"]) {
    const id = await from(mark);
    assert.deepEqual(await get(id, "note.txt"), [200, "value [redacted] end"], mark);
    const [status, body] = await get(id, "holds.bin");
    assert.deepEqual([status, body.includes(secret)], [403, false], mark);
    assert.deepEqual(await get(id, "clean.bin"), [200, "\u0000 1"], mark);
    const again = (await claimedEnd(store, id), await start({ files_from_run: id })).body.run_id;
    await (await claimed(again)).take();
    assert.equal((await get(again, "holds.bin"))[0], 403);
  }
  const copied = await from("none");
  assert.equal((await get(copied, "holds.bin"))[0], 200);
});

/** Run `id`, claimed by hand, ended. */
const claimedEnd = async (store, id) => {
  const run = await store.runs.get(id);
  await store.runs.update({ runId: id, epoch: run.epoch, runner: run.runner }, { state: "ended" });
};

test("an end that could not count its files withholds them in the new run too", async (t) => {
  const { ended, store } = await world(t, { runner: false });
  const first = await ended();
  const marker = JSON.stringify("unscanned");
  const real = store.runs.launchWithCensus.bind(store.runs);
  assert.equal((await real(first)).census, null);
  const runs = new Proxy(store.runs, { get: (target, name) => name === "launchWithCensus" ? async (id) => ({ ...(await real(id)), census: marker }) : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  const over = new Proxy(store, { get: (target, name) => name === "runs" ? runs : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  assert.deepEqual(await earlierRuns({ store: over, sealKey: randomBytes(32), outOfScope: async () => false }).carried("new", { run: first, epoch: 2 }, null), { census: marker });
  // A start writes it into the new run's launch row, where every read of its files looks.
  const { writeLaunch } = await import("../dist/store/sqlite/run-launch.js");
  const wrote = [];
  await writeLaunch({ run: async (_sql, ...values) => void wrote.push(values) }, "new", { body: null, census: marker }, 1);
  assert.equal(wrote.at(-1)[3], marker);
});

test("an earlier run's count goes along whatever it says, so a file that came into its folder after the count is withheld in the new run", async (t) => {
  const { ended, store } = await world(t, { runner: false });
  const first = await ended();
  const sealKey = randomBytes(32);
  const folder = mkdtempSync(join(tmpdir(), "agentrun-counted-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "clean.txt"), "clean\n");
  // Every file counted, nothing cut in any.
  const count = JSON.stringify(await censusOf(localWorkspace(folder), ["handed-value-1234"], sealKey));
  assert.deepEqual(Object.values(JSON.parse(count).files).map((file) => file.cut), [[]]);
  const real = store.runs.launchWithCensus.bind(store.runs);
  const runs = new Proxy(store.runs, { get: (target, name) => name === "launchWithCensus" ? async (id) => ({ ...(await real(id)), census: count }) : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  const over = new Proxy(store, { get: (target, name) => name === "runs" ? runs : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  const { census } = await earlierRuns({ store: over, sealKey, outOfScope: async () => false }).carried("new", { run: first, epoch: 1 }, null);
  assert.equal(census, count);
  const read = (path, text) => censusCut(census, path, Buffer.from(text), text, sealKey);
  assert.deepEqual(read("clean.txt", "clean\n"), []);
  assert.equal(read("late.txt", "handed-value-1234\n"), "unreadable", "written after the count");
  assert.equal(read("clean.txt", "handed-value-1234\n"), "unreadable", "changed after the count");
});

test("what belongs to one run alone stays behind, and nothing else", () => {
  for (const path of [".learning", ".learning/a", "inputs/message.md", ".agentrun/tmp/x", ".agentrun/output/x", ".agentrun/computerd/x", ".agentrun/size"]) assert.equal(staysBehind(path), true, path);
  for (const path of [".learnings", "inputs", "inputs/other.md", "deep/inputs/message.md", ".agentrun", ".agentrun/kept", ".agents/skills/a/SKILL.md", ".git/HEAD"]) assert.equal(staysBehind(path), false, path);
});
