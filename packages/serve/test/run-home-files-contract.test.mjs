// Pin the bytes and headers sent by the run and home file routes. The workspace
// disk also uses the same list limit, with desk/ ahead of agents/.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { purgingKey } from "../dist/agent-delete.js";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { workspaceTestHooks } from "../dist/workspace.js";
import { agentHomeFolder, recordingsFolder, runFolder } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { call, serve, withEnv } from "./support.mjs";

const stamp = "2026-07-01T12:00:00.000Z";
const home = "/agents/keeper/home/files";
const run = "/runs/report/files";
const plain = "text/plain; charset=utf-8";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const file = (path, size_bytes, modified_at = stamp) => ({ path, size_bytes, modified_at, content_type: plain });

// Hash the raw error replies, including the fixed request ID and field order.
const refusals = {
  range: "b989998335afa796306bcef8711d5d6a3dfd54a00c7e907f1b8076ff67912501",
  cut: "b304bd5629b55851a4174d215abea9d2da9ba1cb99cbf06fe848c2edc718ee02",
  file: "81defa89565917bfa251a881cff60fd9951398d9cc7c72ded7b376b124f896ad",
  disabled: "a22fdf2e2bd941c88c710c35495a1daa3947cd9aa2b0f5e1a471505ada4cd9c7",
  agent: "e7a77e607f8c6f8bd9fbbb63ed2cd57e57683e06bf2935255eb28ddfd86a68d8",
  purging: "9ae73a5840aefb75269e78249f8ce35ccea36eb752ad063ccde1a4e19c1519b2",
};

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const server = await serve(t, { runner: false, shed: false, ...options });
  await server.store.agents.create({ id: "keeper", name: "Keeper" }, { id: "first", kind: "agentic", body: { tools: [] } });
  const send = async (path, status, { method = "GET", body, range, refusal } = {}) => {
    const reply = await call(server.port, { path: "/v2" + path, method, body, headers: {
      authorization: "Bearer " + server.token, host: "127.0.0.1:7340", "x-request-id": "file-contract",
      ...(range ? { range } : {}),
    } });
    assert.equal(reply.status, status, method + " " + path);
    if (status >= 400) assert.equal(hash(reply.text), refusal, method + " " + path);
    return reply;
  };
  return { ...server, send, folder: agentHomeFolder(server.data, "keeper") };
}

async function fixed(path, text) {
  await writeFile(path, text);
  await utimes(path, new Date(stamp), new Date(stamp));
}

test("home and workspace disk list exactly 2,000 files and truncate only at 2,001", async (t) => {
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const region = "aws-us-east-1";
  const control = archilControlFetch({ region, strict: true });
  const disk = new FakeArchilDisk();
  const { store, api, folder, send } = await fixture(t, {
    archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk: id }) => Object.assign(disk, { id }) },
  });
  await saveArchilSettings(store, { region, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  assert.equal((await api("POST", "/workspace/disk")).status, 200);
  await mkdir(folder, { recursive: true });
  const names = Array.from({ length: 2000 }, (_, i) => "f" + String(i).padStart(4, "0") + ".txt");
  const put = async (name) => {
    await fixed(join(folder, name), "x");
    await disk.putObject("desk/batch/" + name, Buffer.from("x"));
  };
  for (let i = 0; i < names.length; i += 32) await Promise.all(names.slice(i, i + 32).map(put));
  for (const truncated of [false, true]) {
    if (truncated) await put("f2000.txt");
    for (const path of [home, "/workspace/disk/files?under=desk/batch"]) {
      const listed = await send(path, 200);
      const files = names.map((name) => file(path === home ? name : "desk/batch/" + name, 1));
      assert.equal(listed.json.files.length, 2000);
      assert.equal(listed.json.truncated, truncated);
      const expected = { ...(path === home ? { agent_id: "keeper" } : {}), files, complete: true, truncated };
      assert.equal(hash(listed.text), hash(JSON.stringify(expected)));
    }
  }
});

test("run file lists, cut names, streams, range errors and recordings keep their wire format", async (t) => {
  const { send, data, store } = await fixture(t);
  await store.runs.create({ id: "report", agentId: "keeper", revisionId: "first" },
    { body: { input: { content: "Report." }, title: "Report", place: { mode: "runner" } } });
  const work = runFolder(data, "keeper", "report");
  const recordings = recordingsFolder(data, "keeper", "report");
  await mkdir(join(work, "recordings"), { recursive: true });
  await mkdir(recordings, { recursive: true });
  await fixed(join(work, "notes.txt"), "one two\n");
  await fixed(join(work, "recordings", "screen.webm"), "ordinary");
  await fixed(join(recordings, "screen.webm"), "recorded");
  for (const cut of ["", "?cut=run"]) {
    const entry = { ...file("notes.txt", 8), ...(cut ? { name: "notes.txt" } : {}) };
    assert.equal((await send(run + cut, 200)).text, JSON.stringify({ run_id: "report", files: [entry], complete: true, truncated: false }));
  }
  const path = run + "/notes.txt";
  assert.equal((await send(path, 200)).text, "one two\n");
  const cut = await send(path + "?cut=run", 200);
  assert.equal(cut.text, "one two\n");
  assert.equal(cut.headers["x-agentrun-cut"], "run");
  assert.equal((await send(run + "/recordings/screen.webm", 200)).text, "recorded");
  for (const method of ["GET", "HEAD"]) {
    const { text, headers } = await send(path + "?download=1", 206, { method, range: "bytes=1-3" });
    assert.equal(text, method === "HEAD" ? "" : "ne ");
    assert.equal(headers["content-range"], "bytes 1-3/8");
    assert.equal(headers["content-length"], "3");
    assert.equal(headers["content-disposition"], "attachment; filename=\"notes.txt\"; filename*=UTF-8''notes.txt");
    assert.equal(headers["content-type"], plain);
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["x-content-type-options"], "nosniff");
  }
  const past = await send(path, 416, { range: "bytes=8-", refusal: refusals.range });
  assert.equal(past.headers["content-range"], "bytes */8");
  await send(run + "?cut=unknown", 400, { refusal: refusals.cut });
  await send(run + "/missing", 404, { refusal: refusals.file });
});

for (const method of ["PUT", "DELETE"]) {
  test(method + " checks home writes before a host-owned path", async (t) => {
    workspaceTestHooks.byPath = true;
    t.after(() => { workspaceTestHooks.byPath = undefined; });
    const { send } = await fixture(t);
    await send(home + "/learning/notes.txt", 501, { method, refusal: refusals.disabled });
    await send(home.replace("keeper", "missing") + "/learning/notes.txt", 404, { method, refusal: refusals.agent });
  });
}

test("archived home writes and removals honor the purge mark", { skip: process.platform !== "linux" }, async (t) => {
  const { store, send, folder } = await fixture(t);
  await store.agents.archive("keeper", true);
  const path = home + "/notes.txt";
  const dest = join(folder, "notes.txt");
  const put = { method: "PUT", body: "home\n" };
  const del = { method: "DELETE" };
  // The write stamps the file on disk. Check that exact time before fixing it for the list.
  const wrote = await send(path, 200, put);
  assert.equal(wrote.text, JSON.stringify(file("notes.txt", 5, new Date((await stat(dest)).mtimeMs).toISOString())));
  await utimes(dest, new Date(stamp), new Date(stamp));
  await mkdir(join(folder, "learning"));
  await fixed(join(folder, "learning", "private.txt"), "hidden");
  const files = [{ path: "learning", host_owned: true }, file("notes.txt", 5)];
  assert.equal((await send(home, 200)).text, JSON.stringify({ agent_id: "keeper", files, complete: true, truncated: false }));
  assert.equal((await send(path, 200)).text, "home\n");
  await store.settings.put(purgingKey("keeper"), true);
  await send(path, 409, { ...put, body: "late", refusal: refusals.purging });
  await send(path, 409, { ...del, refusal: refusals.purging });
  assert.equal(await readFile(dest, "utf8"), "home\n");
  await store.settings.remove(purgingKey("keeper"));
  const removed = await send(path, 204, del);
  assert.equal(removed.text, "");
  assert.equal(removed.headers["cache-control"], "no-store");
  assert.equal(removed.headers["x-content-type-options"], "nosniff");
  await send(path, 404, { refusal: refusals.file });
});
