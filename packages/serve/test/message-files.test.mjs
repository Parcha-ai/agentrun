// A message's file_ids (messagefiles/1): the server checks them as a run's own at its start and writes their ids on the
// message's row; the runner copies the files into the run's inputs/<message id>/ before the agent reads the message, whose
// words then say where they are. In both of the server's storage modes, in the runner's process and in a run's own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { agent, client, FAUX, follow, runDir, runsFolders, scratch, serve as serveOff, startInProcessRunner, startServe, whenFree, withEnv, writableTree } from "./support.mjs";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { ApiError } = await import("../dist/errors.js");
const { MAX_FILES_PER_RUN, Uploads, uploadTestHooks } = await import("../dist/uploads.js");
const { messageFileIds, placeMessageFiles, runnerMessageFiles } = await import("../dist/runner/message-files.js");
const { workspaceAt } = await import("../dist/workspace/index.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { traceOf } = await import("../dist/runner/learning-end.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { startRunner } = await import("../dist/runner/runner.js");

/** Stands in for a harness that weighs more than a small host has. */
const HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const quiet = () => {};
const soon = () => new Promise((resolve) => setTimeout(resolve, 50));
/** The id the server gives a message sent with none: `m`, the time in base 36, eight hex digits. */
const MESSAGE_ID = /^m[0-9a-z]{8,9}[0-9a-f]{8}$/;
/** A server whose operator turned files on a message on. */
const serve = (t, more = {}) => serveOff(t, { messageFiles: true, ...more });

/** POST /v2/files?path=<path> with `bytes` as the body: the answer's file. */
async function upload({ baseUrl, token }, path, bytes) {
  const response = await fetch(`${baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", body: bytes, headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" } });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.file;
}

/** A request's answer, a 202. */
async function answered(first) {
  const answer = await first;
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  return answer;
}

/** A finished run of an agent that reads files. */
async function finished(api, id) {
  const saved = await whenFree(() => api("POST", "/agents", agent(id, { tools: ["read"] })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: "First question." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  return run.body.run_id;
}

/** The message's row on the timeline, once the run has ended again. */
async function said(api, runId, words) {
  const { rows } = await follow(api, runId, ["completed"], { done: (all) => all.some((one) => one.kind === "user_message" && (one.text ?? one.summary ?? "").includes(words)) });
  const row = rows.find((one) => one.kind === "user_message" && (one.text ?? one.summary ?? "").includes(words));
  assert.ok(row, JSON.stringify(rows.map((one) => [one.kind, one.text ?? one.summary])));
  return row.text ?? row.summary;
}

for (const [where, more] of [["in the runner's process", {}], ["in the run's own process", { childRuns: {} }]]) {
  test(`a message's files are in the run's inputs/<message id>/ byte for byte and named after its words, ${where}`, { timeout: 120_000 }, async (t) => {
    const server = await serve(t, more);
    const { api } = server;
    const runId = await finished(api, "message-files");
    // Past one piece, so the bytes cross in more than one.
    const blob = randomBytes(5 * 1024 * 1024 + 3);
    const files = [await upload(server, "docs/plan.md", Buffer.from("# Plan\n")), await upload(server, "blob.bin", blob)];
    assert.equal((await api("GET", "/capabilities")).body.features.messages.files, true);
    const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Read the plan.", file_ids: files.map((file) => file.file_id) }));
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const text = await said(api, runId, "Read the plan.");
    const dir = `inputs/${sent.body.message_id}`;
    // Hosts read both shapes: the id names the folder, and the line ends the message's words.
    assert.match(sent.body.message_id, MESSAGE_ID);
    assert.equal(text, `Read the plan.\n\nFiles for this message: "${dir}/docs/plan.md" (7 B), "${dir}/blob.bin" (5.0 MB).`);
    const work = join(await runDir(server.data, runId), "work");
    assert.equal(await readFile(join(work, dir, "docs/plan.md"), "utf8"), "# Plan\n");
    assert.ok((await readFile(join(work, dir, "blob.bin"))).equals(blob));
  });
}

test("a message's file_ids are checked as a start's: 422 at the field, 503 beside an earlier runner, and nothing is written", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api, store } = server;
  const runId = await finished(api, "message-files-checked");
  const before = (await store.commands(runId, 0)).length;
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const pending = (await api("POST", "/files", { path: "b.txt", size_bytes: 1 })).body.file;
  const refused = async (file_ids, field) => {
    const answer = await api("POST", `/runs/${runId}/messages`, { content: "Read it.", file_ids });
    assert.deepEqual([answer.status, answer.body.error?.fields?.[0]?.field], [422, field], JSON.stringify(answer.body));
  };
  await refused("a", "file_ids");
  await refused(["no-such-file"], "file_ids[0]");
  await refused([file.file_id, pending.file_id], "file_ids[1]");
  await refused([file.file_id, file.file_id], "file_ids");
  await refused(Array.from({ length: MAX_FILES_PER_RUN + 1 }, (_, i) => `f${i}`), "file_ids");
  await store.runners.put({ runner: "runner-old", incarnation: "i-old", refused: null, slots: 4, version: "0.1.0-beta.1300" });
  const early = await api("POST", `/runs/${runId}/messages`, { content: "Read it.", file_ids: [file.file_id] });
  assert.deepEqual([early.status, early.body.error?.code], [503, "unavailable"], JSON.stringify(early.body));
  assert.equal((await api("GET", "/capabilities")).body.features.messages.files, false);
  assert.equal((await store.commands(runId, 0)).length, before, "no message was written");
  const plain = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "No files.", file_ids: [] }));
  assert.equal(plain.status, 202, "an empty list is none");
  await store.runners.remove("runner-old", "i-old");
  await follow(api, runId, ["completed"]);
});

test("AGENTRUN_MESSAGE_FILES: only 1 turns files on a message on", { timeout: 90_000 }, async (t) => {
  for (const [value, on] of [[undefined, false], ["", false], ["0", false], ["true", false], ["1", true]]) {
    withEnv(t, value === undefined ? {} : { AGENTRUN_MESSAGE_FILES: value }, ["AGENTRUN_MESSAGE_FILES"]);
    const { api, close } = await serveOff(t, { runner: false });
    assert.equal((await api("GET", "/capabilities")).body.features.messages.files, on, String(value));
    await close();
  }
});

test("off, a message with files is refused before anything is written, to a run at rest and to a running turn; one without is taken as ever", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_MESSAGE_FILES"]);
  const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const dir = await scratch(t);
  const [release, noted] = [join(dir, "release"), join(dir, "requests")];
  t.after(async () => {
    // The turn's fetch waits for this file for good: a test that failed before it wrote it would never end.
    await writeFile(release, "");
  });
  withEnv(t, { [REQUESTS_ENV]: noted });
  const server = await serveOff(t, { faux: fixture("faux-gate.mjs"), harnessTable: fauxTable(fixture("faux-gate.mjs")), fauxWeb: fixture("faux-gate-web.mjs") });
  const { api, store } = server;
  const ask = `Fetch http://public.example/ once ${release} exists.`;
  assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-off", { harness: "pi", instructions: ask, tools: ["web_fetch", "read"] })))).status, 201);
  const runId = (await api("POST", "/agents/message-files-off/runs", { input: { content: ask } })).body.run_id;
  for (const end = Date.now() + 30_000; !notedRequests(noted).length; await soon()) assert.ok(Date.now() < end, "the turn runs");
  await follow(api, runId, ["working"]);
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const now = async () => {
    const { status, ended_at } = (await api("GET", `/runs/${runId}`)).body;
    return { status, ended_at, state: (await store.runs.get(runId)).state, messages: await store.commands(runId, 0), requests: notedRequests(noted).length };
  };
  const refused = async (status) => {
    const before = await now();
    assert.equal(before.status, status);
    const answer = await api("POST", `/runs/${runId}/messages`, { content: "Read it.", file_ids: [file.file_id] });
    assert.deepEqual([answer.status, answer.body.error?.code, answer.body.error?.capability], [501, "unsupported_here", "messages.files"], JSON.stringify(answer.body));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await now(), before, "no message, no turn and no model request");
  };
  await refused("working");
  await writeFile(release, "");
  await follow(api, runId, ["completed"]);
  await refused("completed");
  const plain = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "No files.", file_ids: [] }));
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.deepEqual((await store.commands(runId, 0)).at(-1).body, { text: "No files.", message_id: plain.body.message_id });
  await said(api, runId, "No files.");
});

test("a message taken while files were on is delivered with them, once, by a server started with them off, and its repeat there gets the first answer", { timeout: 90_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_MESSAGE_FILES"]);
  const root = await scratch(t);
  const data = join(root, "agents");
  const first = await serve(t, { data, runner: false });
  const stop = await startInProcessRunner(data, { faux: FAUX, mcpOwn: first.own });
  const runId = await finished(first.api, "message-files-turned");
  const spent = async ({ api }) => (await api("GET", `/runs/${runId}`)).body.cost.tokens.requests;
  const before = await spent(first);
  await stop();
  const file = await upload(first, "a.txt", Buffer.from("kept"));
  const send = ({ api }, key) => api("POST", `/runs/${runId}/messages`, { content: "Read it.", file_ids: [file.file_id] }, { "idempotency-key": key });
  const sent = await send(first, "once");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await first.close();
  const second = await serveOff(t, { data });
  assert.equal((await second.api("GET", "/capabilities")).body.features.messages.files, false);
  const path = `inputs/${sent.body.message_id}/a.txt`;
  assert.ok((await said(second.api, runId, "Read it.")).includes(path));
  assert.equal(await readFile(join(await runDir(data, runId), "work", path), "utf8"), "kept");
  const messages = await second.store.commands(runId, 0);
  const repeat = await send(second, "once");
  assert.deepEqual([repeat.status, repeat.body], [202, sent.body], "the first answer");
  const other = await send(second, "another");
  assert.deepEqual([other.status, other.body.error?.code], [501, "unsupported_here"], JSON.stringify(other.body));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await second.store.commands(runId, 0), messages, "no second message");
  assert.equal(await spent(second), before + 1, "one turn");
  await second.close();
  // The refusal is not kept under its key: turned on again, the same request is taken, once.
  const third = await serve(t, { data, runner: false });
  // The runner of the server before is still on the store's list, of this build's own version: below the floor until the release that has it.
  for (const row of await third.store.runners.live(30_000)) await third.store.runners.put({ ...row, version: "0.1.0-beta.1479" });
  const taken = await send(third, "another");
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  assert.deepEqual((await send(third, "another")).body, taken.body);
  assert.equal((await third.store.commands(runId, 0)).length, messages.length + 1, "one message");
});

test("Mode 2: a message's files go from the server's uploads disk into the run's folder by its runner, in the runner's process and in the run's own", { timeout: 180_000 }, async (t) => {
  for (const more of [{}, { childRuns: {} }]) {
    withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_SEAL_KEY", "AGENTRUN_UPLOAD_RETENTION"]);
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-files-"));
    const [data, ownData] = [join(root, "server"), join(root, "runner")];
    mkdirSync(ownData);
    const disks = new Map();
    const makeDisk = ({ disk: id }) => {
      if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
      return disks.get(id);
    };
    const fake = archilControlFetch({ region: "aws-us-east-1" });
    const control = { baseUrl: fake.baseUrl, fetch: fake.fetch };
    const server = await startServe({ data, port: 0, faux: FAUX, messageFiles: true, runnerApart: true, mcpLoopback: true, drainTimeout: "5s", archilControl: { ...control, makeDisk }, harnessTable: fauxTable(HARNESS) });
    const store = await openSqliteStore({ dataDir: data, role: "runner" });
    let close;
    t.after(async () => {
      await close?.();
      await store.close().catch(() => {});
      await server.close();
      await writableTree(root).then(() => rm(root, { recursive: true, force: true }));
    });
    await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    close = await startInProcessRunner(data, { faux: FAUX, mcpOwn: server.own, ownData, archil: { makeDisk, control }, harnessTable: fauxTable(HARNESS), ...more });
    const api = client(server.baseUrl, server.token);
    const runId = await finished(api, "message-files-far");
    const file = await upload(server, "docs/plan.md", Buffer.from("# Far\n"));
    // This server's runner is apart, of this build's own version: below the floor until the release that has it. A message
    // refused for it leaves its file to retention, as if it was never named.
    const marks = () => [...disks.values()].flatMap((disk) => [...disk.files.keys()].filter((key) => key.endsWith(`${file.file_id}/runs/${runId}`))).length;
    const early = await api("POST", `/runs/${runId}/messages`, { content: "Read it too soon.", file_ids: [file.file_id] });
    assert.equal(early.status, 503, JSON.stringify(early.body));
    assert.equal(marks(), 0, "kept for no run");
    await store.runners.live(60_000).then((rows) => Promise.all(rows.map((row) => store.runners.put({ ...row, version: "0.1.0-beta.1479" }))));
    // So does one refused because no run of its harness ever fits this host's memory (one of pi's always does).
    assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-big", { harness: "claude-agent" })))).status, 201);
    const big = (await whenFree(() => api("POST", "/agents/message-files-big/runs", { input: { content: "First question." } }))).body.run_id;
    await follow(api, big, ["completed"]);
    const memory = process.constrainedMemory;
    process.constrainedMemory = () => 64 * 1024 * 1024;
    try {
      const small = await api("POST", `/runs/${big}/messages`, { content: "Read it with no room.", file_ids: [file.file_id] });
      assert.deepEqual([small.status, small.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(small.body));
      assert.equal([...disks.values()].flatMap((disk) => [...disk.files.keys()]).filter((key) => key.endsWith(`${file.file_id}/runs/${big}`)).length, 0, "kept for no run either");
    } finally {
      process.constrainedMemory = memory;
    }
    const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Read the far plan.", file_ids: [file.file_id] }));
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(marks(), 1, "kept for the run from its 202 on");
    const text = await said(api, runId, "Read the far plan.");
    const path = `inputs/${sent.body.message_id}/docs/plan.md`;
    assert.ok(text.includes(path), text);
    const found = [...disks.values()].flatMap((disk) => [...disk.files].filter(([key]) => key.endsWith(path)).map(([, bytes]) => Buffer.from(bytes).toString()));
    assert.deepEqual(found, ["# Far\n"]);
  }
});

test("a file deleted before its message is delivered refuses the message in words; a second delivery leaves one copy; a row of another run gives no file", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  const { api, store, data } = server;
  assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-row", { tools: ["read"] })))).status, 201);
  const runs = [];
  for (let i = 0; i < 2; i++) runs.push((await api("POST", "/agents/message-files-row/runs", { input: { content: "Q" } })).body.run_id);
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const command = await store.command(runs[0], { kind: "steer", body: { text: "Read it.", message_id: "m1", file_ids: [file.file_id] } });
  assert.deepEqual(messageFileIds(command), [file.file_id]);
  const workspace = workspaceAt(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-files-work-")));
  const from = () => runnerMessageFiles({ store, data }, runs[0], quiet);
  for (let i = 0; i < 2; i++) assert.match((await placeMessageFiles(from(), workspace, command, true, quiet)).body.text, /^Read it\.\n\n.*inputs\/m1\/a\.txt/s);
  assert.deepEqual((await workspace.list("inputs/m1")).map((entry) => entry.name), ["a.txt"]);
  assert.deepEqual(await runnerMessageFiles({ store, data }, runs[1], quiet).list(command.id), { value: [] }, "another run's row");
  assert.equal((await api("DELETE", `/files/${file.file_id}`)).status, 204);
  await assert.rejects(placeMessageFiles(from(), workspace, command, true, quiet), /^Error: The message was not delivered: .*: There is no file /);
});

test("a system error at a message's files is the server's log's alone: the refusal, which any reader of the run sees, names no path of the server", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  const { api, store, data } = server;
  assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-words", { tools: ["read"] })))).status, 201);
  const runId = (await api("POST", "/agents/message-files-words/runs", { input: { content: "Q" } })).body.run_id;
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const command = await store.command(runId, { kind: "steer", body: { text: "Read it.", message_id: "m1", file_ids: [file.file_id] } });
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-files-work-"));
  const lines = [];
  const log = (line) => lines.push(line);
  const refusal = async (workspace) => {
    lines.length = 0;
    const error = await placeMessageFiles(runnerMessageFiles({ store, data }, runId, log), workspace, command, true, log).then(() => assert.fail("placed"), (thrown) => thrown);
    assert.equal(error.message, "The message was not delivered: its files could not be copied into the run's workspace: the server could not read or write them");
    assert.equal(error.cause, undefined);
    return lines.join("\n");
  };
  // Writing: a system error, and one an ApiError carries on.
  const failing = (error) => Object.assign(Object.create(workspaceAt(work)), { remove: async () => { throw error; } });
  assert.match(await refusal(failing(new Error("ENOSPC: no space left on device, write '/srv/x'"))), /ENOSPC.*\/srv\/x/);
  assert.match(await refusal(failing(new ApiError("upstream_failed", "disk uploads-1 can't be read: EIO /srv/x"))), /EIO \/srv\/x/);
  // Reading, by the runner: a folder where the upload's bytes were (no right taken away: root reads all the same).
  const bytes = join(data, "files", file.file_id, "bytes");
  await rm(bytes);
  mkdirSync(bytes);
  assert.match(await refusal(workspaceAt(work)), /EISDIR|not a file/);
});

/** A message naming a.txt and b.txt: `hooks.files` and `hooks.bytes` run at the server's answers, the others at the
 *  workspace's own calls, which are noted. */
function copied(hooks = {}) {
  const files = ["a.txt", "b.txt"].map((path) => ({ file_id: path, path, size_bytes: 1 }));
  const from = { list: async () => (await hooks.files?.(), { value: files }), read: async (_, index) => (await hooks.bytes?.(index)) ?? { value: Buffer.from("x") } };
  const plain = hooks.workspace ?? workspaceAt(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-files-work-")));
  const calls = [];
  const noted = (name) => async (...given) => {
    calls.push(name);
    await hooks[name]?.();
    return plain[name](...given);
  };
  const workspace = Object.assign(Object.create(plain), { list: noted("list"), remove: noted("remove"), write: noted("write"), mkdir: noted("mkdir") });
  const names = async () => (await plain.list("inputs/m1").catch(() => [])).map((entry) => entry.name);
  const place = (stopped) => placeMessageFiles(from, workspace, { id: 1, kind: "steer", body: { text: "Read them.", message_id: "m1", file_ids: ["a.txt", "b.txt"] } }, true, quiet, stopped);
  return { place, plain, calls, names };
}

for (const what of ["files", "list", "bytes", "write"]) {
  test(`a copy stopped while its ${what} call hangs asks nothing more of the workspace once that answers: what the next claim put there stays`, async () => {
    let go, reached;
    const held = new Promise((resolve) => (go = resolve));
    const at = new Promise((resolve) => (reached = resolve));
    const old = copied({ [what]: () => (reached(), held) });
    const stop = new AbortController();
    const placing = old.place(stop.signal);
    const refused = assert.rejects(placing, /the run was stopped/);
    await at;
    stop.abort();
    await refused;
    const before = [...old.calls];
    // The claim was lost: the next one hands the message on again, into the same folder.
    const next = copied({ workspace: old.plain });
    await next.place();
    go();
    if (what === "write") {
      // clear checks whether to remove the files only after the outstanding copy settles.
      const error = await placing.catch((error) => error);
      await new Promise((resolve) => error.clear(() => {
        resolve();
        return false;
      }));
    } else await soon();
    assert.deepEqual(old.calls, before, "nothing more");
    assert.deepEqual(await next.names(), ["a.txt", "b.txt"]);
  });
}

test("a refused message's files are cleared by the copy that wrote them, and only while the run goes on", async () => {
  const refusal = (one) => one.place().then(() => assert.fail("placed"), (error) => error);
  const one = copied({ bytes: (index) => (index === 1 ? { refused: "There is no file b." } : undefined) });
  const error = await refusal(one);
  error.clear(() => false);
  await soon();
  assert.deepEqual(await one.names(), ["a.txt"], "left for the next claim, or its computer let go: kept");
  error.clear(() => true);
  await soon();
  assert.deepEqual(await one.names(), []);
  // A copy refused before it emptied the folder made nothing in it: what is there is another's.
  await copied({ workspace: one.plain }).place();
  (await refusal(copied({ workspace: one.plain, files: () => { throw new Error("EIO"); } }))).clear(() => true);
  await soon();
  assert.deepEqual(await one.names(), ["a.txt", "b.txt"]);
});

for (const [where, more] of [["in the runner's process", {}], ["in the run's own process", { childRuns: {} }]]) {
  test(`a message refused at its second file leaves the first nowhere in the run's folder, ${where}`, { timeout: 90_000 }, async (t) => {
    const server = await serve(t, more);
    const { api, data } = server;
    const runId = await finished(api, "message-files-second");
    const inputs = join(await runDir(data, runId), "work", "inputs");
    let first = false;
    t.mock.method(Uploads.prototype, "piece", async (file) => {
      if (file.path === "a.txt") return Buffer.from("a");
      first = (await readdir(inputs, { recursive: true })).some((name) => name.endsWith("a.txt"));
      throw new ApiError("not_found", "There is no file b.");
    });
    const file_ids = [];
    for (const name of ["a.txt", "b.txt"]) file_ids.push((await upload(server, name, Buffer.from(name[0]))).file_id);
    const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Read both.", file_ids }));
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual((await refusedBy(api, runId)).refused_messages.map((one) => one.message_id), [sent.body.message_id]);
    assert.ok(first, "the first file was there when the second was refused");
    for (const end = Date.now() + 10_000; existsSync(join(inputs, sent.body.message_id)); await soon()) assert.ok(Date.now() < end, "the first file is still there");
  });
}

test("a message's files never leave the run's folder: inputs, or the message's own folder in it, made a link to elsewhere refuses the message, and nothing there is removed or written", { timeout: 60_000 }, async () => {
  const command = { id: 1, kind: "steer", body: { text: "Read it.", message_id: "m1", file_ids: ["f1"] } };
  const from = { list: async () => ({ value: [{ file_id: "f1", path: "a.txt", size_bytes: 1 }] }), read: async () => ({ value: Buffer.from("a") }) };
  for (const link of ["inputs", "inputs/m1"]) {
    const [work, outside] = ["work", "outside"].map((name) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `message-files-${name}-`)));
    mkdirSync(join(outside, "m1"));
    await Promise.all([writeFile(join(outside, "kept.txt"), "kept"), writeFile(join(outside, "m1", "kept.txt"), "kept")]);
    if (link !== "inputs") mkdirSync(join(work, "inputs"));
    await symlink(outside, join(work, link));
    await assert.rejects(placeMessageFiles(from, workspaceAt(work), command, true, quiet), /^Error: The message was not delivered: /, link);
    assert.deepEqual((await readdir(outside, { recursive: true })).sort(), ["kept.txt", "m1", "m1/kept.txt"], link);
  }
});

/** Run `runId`'s view once it lists a refused message. */
async function refusedBy(api, runId) {
  for (const end = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const view = (await api("GET", `/runs/${runId}`)).body;
    if (view.refused_messages.length) return view;
    assert.ok(Date.now() < end, "the message was refused");
  }
}

test("a message whose file went after its 202 is in refused_messages with why, and the agent never reads its words; the next message goes on as usual", { timeout: 90_000 }, async (t) => {
  // No runner yet: the message and its file's delete both land before anything delivers it.
  const server = await serve(t, { runner: false });
  const { api } = server;
  assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-gone", { tools: ["read"] })))).status, 201);
  const runId = (await api("POST", "/agents/message-files-gone/runs", { input: { content: "First question." } })).body.run_id;
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const sent = await api("POST", `/runs/${runId}/messages`, { content: "Read what went.", file_ids: [file.file_id] });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await api("DELETE", `/files/${file.file_id}`)).status, 204);
  const close = await startInProcessRunner(server.data, { faux: FAUX, mcpOwn: server.own });
  t.after(() => close());
  const view = await refusedBy(api, runId);
  assert.equal(view.refused_messages[0].message_id, sent.body.message_id);
  assert.match(view.refused_messages[0].reason, /^The message was not delivered: its files could not be copied/);
  const { rows } = await follow(api, runId, ["completed"]);
  assert.ok(!JSON.stringify(rows).includes("Read what went."), "no half message");
  const next = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Never mind." }));
  assert.equal(next.status, 202, JSON.stringify(next.body));
  await said(api, runId, "Never mind.");
});

test("a message that declines a waiting call brings its files; refused for a file that went, the call still waits for its answer", { timeout: 90_000 }, async (t) => {
  const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const server = await serve(t, { faux: fixture("faux-gate.mjs"), harnessTable: fauxTable(fixture("faux-gate.mjs")), fauxWeb: fixture("faux-gate-web.mjs"), accounts: true, openSetup: true });
  const { api, store } = server;
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  const ask = "Fetch http://public.example/ once.";
  assert.equal((await whenFree(() => api("POST", "/agents", agent("message-files-decline", { harness: "pi", instructions: ask, tools: ["web_fetch", "read"] })))).status, 201);
  const runId = (await api("POST", "/agents/message-files-decline/runs", { input: { content: ask } })).body.run_id;
  await follow(api, runId, ["input_required"]);
  const { pending } = (await api("GET", `/runs/${runId}`)).body;
  // A row whose file is gone by its delivery, as the server writes one.
  await store.command(runId, { kind: "deny", body: { approval: pending.id, note: "Read what went.", by: "message", message_id: "m-gone", file_ids: ["gone"] } });
  assert.equal((await refusedBy(api, runId)).refused_messages[0].message_id, "m-gone");
  // Woken to read the row, the run goes back to waiting for the same answer.
  await follow(api, runId, ["input_required"]);
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.id, pending.id);
  const file = await upload(server, "cached.txt", Buffer.from("cached"));
  const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Use my copy.", file_ids: [file.file_id] }));
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const text = await said(api, runId, "Use my copy.");
  const path = `inputs/${sent.body.message_id}/cached.txt`;
  assert.equal(text, `Use my copy.\n\nFiles for this message: "${path}" (6 B).`);
  assert.equal(await readFile(join(await runDir(server.data, runId), "work", path), "utf8"), "cached");
  // Its row is made for who reads the run (run-view.ts withApprovalRows): learning reads the journal's rows, so neither the
  // note nor the line that names its files is a person's words there, however the message was marked.
  assert.deepEqual((await traceOf(store, runId, [])).feedback, []);
});

/** A run whose turn stays open until `release` exists. */
async function heldTurn(t, id, more = {}) {
  const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const dir = await scratch(t);
  const [release, noted] = [join(dir, "release"), join(dir, "requests")];
  withEnv(t, { [REQUESTS_ENV]: noted });
  const server = await serve(t, { faux: fixture("faux-gate.mjs"), harnessTable: fauxTable(fixture("faux-gate.mjs")), fauxWeb: fixture("faux-gate-web.mjs"), ...more });
  const { api } = server;
  const ask = `Fetch http://public.example/ once ${release} exists.`;
  assert.equal((await whenFree(() => api("POST", "/agents", agent(id, { harness: "pi", instructions: ask, tools: ["web_fetch", "read"] })))).status, 201);
  const runId = (await api("POST", `/agents/${id}/runs`, { input: { content: ask } })).body.run_id;
  for (const end = Date.now() + 30_000; !notedRequests(noted).length; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "the turn runs");
  await follow(api, runId, ["working"]);
  return { ...server, runId, ask, release, requests: () => notedRequests(noted) };
}

/** A held run (heldTurn) and a message to it whose file never finishes copying. */
async function copyingForever(t, id, more = {}) {
  // The runner reads the bytes, for a run in a process of its own too.
  let begun = () => {};
  const copying = new Promise((resolve) => (begun = resolve));
  let answer = () => {};
  const answered = new Promise((resolve) => (answer = () => resolve(Buffer.from("a"))));
  t.mock.method(Uploads.prototype, "piece", () => (begun(), answered));
  const server = await heldTurn(t, id, more);
  const { api, runId } = server;
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Read what never comes.", file_ids: [file.file_id] }));
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await copying;
  /** What the message's folder holds half a second after its file's bytes came after all. */
  const late = async () => {
    answer();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return readdir(join(await runDir(server.data, runId), "work", "inputs", sent.body.message_id)).catch(() => []);
  };
  return { ...server, late, messageId: sent.body.message_id };
}

for (const [where, more] of [["in the runner's process", {}], ["in the run's own process", { childRuns: {} }]]) {
  test(`a message whose files were copied, taken back unread by a stop: the run goes on with it once, its files there once, ${where}`, { timeout: 90_000 }, async (t) => {
    const read = Uploads.prototype.piece;
    let copies = 0;
    t.mock.method(Uploads.prototype, "piece", function (...given) { copies++; return read.apply(this, given); });
    const server = await heldTurn(t, "message-files-taken-back", more);
    const { api, runId, release, requests } = server;
    const file = await upload(server, "a.txt", Buffer.from("the file"));
    const sent = await api("POST", `/runs/${runId}/messages`, { content: "Read this one.", file_ids: [file.file_id] });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const { message_id: messageId } = sent.body;
    const inputs = join(await runDir(server.data, runId), "work", "inputs");
    await until(() => existsSync(join(inputs, messageId, "a.txt")), "the file copied", 30_000);
    // pi has the message queued behind the turn.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual([requests().length, copies], [1, 1], "copied, and no request has it yet");
    assert.ok((await api("POST", `/runs/${runId}/stop`, {})).status < 300);
    await until(() => requests().length === 2, "the run goes on by itself", 30_000);
    await writeFile(release, "");
    const { rows } = await follow(api, runId, ["completed"], { done: (all) => all.some((one) => one.kind === "user_message" && (one.text ?? one.summary ?? "").includes("Read this one.")) });
    const told = rows.filter((one) => one.kind === "user_message" && (one.text ?? one.summary ?? "").includes("Read this one.")).map((one) => one.text ?? one.summary);
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.equal(told[0].split(`inputs/${messageId}/a.txt`).length, 2, `named once: ${told[0]}`);
    // The stop came before any work on the job began, and the line behind the job says so: the message is not the stopped one.
    const said = (await journalEntries(server.store.readJournal(runId), BACKGROUND_CONTEXT)).flatMap(({ model }) => (model ?? []).filter(({ role }) => role === "user").map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text ?? "").join(""))));
    assert.deepEqual(said.map((words) => words.split("\n")[0]), [server.ask, "(The message above was stopped before any work on it began.)", "Read this one."]);
    for (const { roles } of requests().slice(1)) assert.equal(roles.split("u").length - 1, said.length, `each of them once: ${roles}`);
    assert.deepEqual((await api("GET", `/runs/${runId}`)).body.refused_messages, []);
    assert.equal(copies, 2, "copied again for the turn that read it");
    // Beside the job's own text (message.md), which its start wrote.
    assert.deepEqual((await readdir(inputs, { recursive: true })).filter((name) => name !== "message.md").sort(), [messageId, `${messageId}/a.txt`]);
    assert.equal(await readFile(join(inputs, messageId, "a.txt"), "utf8"), "the file");
  });
}

for (const [where, more] of [["in the runner's process", {}], ["in the run's own process", { childRuns: {} }]]) {
  for (const [what, status] of [["stop", "input_required"], ["cancel", "cancelled"]]) {
    test(`a ${what} sent while a message's files are copied ends the run at once, its message refused in words, and no model request follows, ${where}`, { timeout: 90_000 }, async (t) => {
      const { api, runId, messageId, requests, late } = await copyingForever(t, `message-files-${what}`, more);
      const before = requests().length;
      const at = Date.now();
      const ended = await api("POST", `/runs/${runId}/${what}`, {});
      assert.ok(ended.status < 300, JSON.stringify(ended.body));
      const view = await refusedBy(api, runId);
      await follow(api, runId, [status], { deadlineMs: 15_000 });
      t.diagnostic(`over after ${Date.now() - at} ms`);
      assert.ok(Date.now() - at < 15_000, "in the usual time");
      assert.deepEqual(view.refused_messages.map((one) => one.message_id), [messageId]);
      assert.match(view.refused_messages[0].reason, /^The message was not delivered: .*stopped/);
      assert.equal(requests().length, before, "no request after it");
      assert.equal((await api("GET", `/runs/${runId}`)).body.cost.tokens.requests, 1, "the request it cut is booked once");
      assert.deepEqual(await late(), [], "bytes that come once the run is over are written nowhere");
    });
  }
}

test("a copy that never ends refuses its message at the limit, and the next message goes on", { timeout: 90_000 }, async (t) => {
  uploadTestHooks.messageFilesMs = 1_000;
  t.after(() => delete uploadTestHooks.messageFilesMs);
  const { api, runId, release, messageId, late } = await copyingForever(t, "message-files-limit");
  const next = await api("POST", `/runs/${runId}/messages`, { content: "Go on without it." });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  const view = await refusedBy(api, runId);
  assert.deepEqual(view.refused_messages.map((one) => one.message_id), [messageId]);
  assert.match(view.refused_messages[0].reason, /^The message was not delivered: .*longer than 1 s/);
  assert.deepEqual(await late(), [], "nor are bytes that come after the limit");
  await writeFile(release, "");
  await said(api, runId, "Go on without it.");
});

test("a completed run opened by a message whose file went asks no model and is at rest again", { timeout: 90_000 }, async (t) => {
  const noted = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-files-rest-")), "requests");
  withEnv(t, { [REQUESTS_ENV]: noted });
  const server = await serve(t, { faux: fileURLToPath(new URL("./fixtures/faux-gate.mjs", import.meta.url)) });
  const { api, store } = server;
  const runId = await finished(api, "message-files-rest");
  const cost = async () => JSON.stringify((await api("GET", `/runs/${runId}`)).body.cost);
  const [asked, spent] = [notedRequests(noted).length, await cost()];
  // Its file is gone by the delivery: the delete lands between the server's check and the runner's read.
  t.mock.method(Uploads.prototype, "piece", async () => { throw new ApiError("not_found", "There is no file f1."); });
  const file = await upload(server, "a.txt", Buffer.from("a"));
  const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: "Read what went.", file_ids: [file.file_id] }));
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual((await refusedBy(api, runId)).refused_messages.map((one) => one.message_id), [sent.body.message_id]);
  await follow(api, runId, ["completed"]);
  assert.equal(notedRequests(noted).length, asked, "no request");
  assert.equal(await cost(), spent);
  assert.equal((await store.commands(runId, 0)).filter((row) => row.takenAt === null).length, 0, "nothing left to do");
});

test("a harness module whose spec cannot place files: a message with files is refused in words for its sender, and none of it reaches the agent", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const sent = [];
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const adapter = {
    id: "takes-steers", check: () => [],
    async open() {
      let state = "new";
      return {
        get state() { return state; },
        async send(text) { state = "running"; sent.push(text); },
        async steer(text) { sent.push(text); return "steered"; },
        turnEnd: () => ended,
        async recover() {}, async settleOpenTurn() {}, async interrupt() {}, async close() {},
      };
    },
  };
  // As a module written before messages brought files: no `messageFiles`.
  const createLoop = createAdapterLoop(() => ({
    adapter, session: { key: "root", label: "root", system: [], tools: [], context: "fresh" }, input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined }, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(() => { end({ status: "completed" }); return runner.close(); });
  await until(() => sent.length === 1, "the run's turn", 10_000);
  const row = await sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "Read this.", message_id: "01a2b0c5-7e2c-7000-b298-4b98f8653470", file_ids: ["file-1"] } });
  const answered = await until(async () => (await opened.server.commands("run-1", row.id - 1)).find((one) => one.id === row.id && one.takenAt !== null), "the message answered", 10_000);
  assert.equal(answered.refused, "this run cannot take files with a message");
  end({ status: "completed" });
  await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the run ended", 10_000);
  assert.deepEqual(sent, ["Find it."], "the agent was handed its input alone, in one turn");
});

test("on the store these tests run on, a file sent with a message is copied once, into that message's run alone, and the message sent again adds nothing", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t);
  const { api, store, data } = server;
  assert.equal(existsSync(join(data, "store.sqlite")), !onPostgres, "the server's store is this run's: Postgres or SQLite");
  const runId = await finished(api, "message-files-once");
  const other = (await answered(api("POST", "/agents/message-files-once/runs", { input: { content: "Another." } }))).body.run_id;
  await follow(api, other, ["completed"]);
  const spent = async () => (await api("GET", `/runs/${runId}`)).body.cost.tokens.requests;
  const before = await spent();
  // Found on the disk: runDir reads the agent from store.sqlite, which a server on Postgres doesn't have.
  const work = async (id) => join(runsFolders(data).find((runs) => existsSync(join(runs, id))), id, "work");
  const inputs = async (id) => (await readdir(join(await work(id), "inputs"), { recursive: true })).sort();
  const [had, otherHad] = [await inputs(runId), await inputs(other)];
  const file = await upload(server, "a.txt", Buffer.from("once"));
  const send = () => api("POST", `/runs/${runId}/messages`, { content: "Read it.", file_ids: [file.file_id] }, { "idempotency-key": "once" });
  const sent = await answered(send());
  assert.ok((await said(api, runId, "Read it.")).includes(`inputs/${sent.body.message_id}/a.txt`));
  const messages = await store.commands(runId, 0);
  assert.deepEqual(messages.map((one) => messageFileIds(one)), [[file.file_id]]);
  const copy = join(sent.body.message_id, "a.txt");
  const once = [...had, sent.body.message_id, copy].sort();
  assert.deepEqual(await inputs(runId), once);
  assert.equal(await readFile(join(await work(runId), "inputs", copy), "utf8"), "once");
  const again = await send();
  assert.deepEqual([again.status, again.body], [202, sent.body], "the first answer");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await store.commands(runId, 0), messages, "no second message");
  assert.deepEqual(await inputs(runId), once, "no second copy");
  assert.equal(await spent(), before + 1, "one turn");
  assert.deepEqual(await inputs(other), otherHad, "nothing of it in another run");
  assert.deepEqual(await store.commands(other, 0), []);
});
