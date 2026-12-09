// A server process trusts the uploads disk's workspaces' index only once its own pass has made it whole
// (uploads-archil.ts WorkspaceUploads.index), so each restart starts a pass. The pass lists the index before it reads a
// record, and a scoped GET /v2/files waits on that listing: it then reads its own workspace's records and those of the
// files the pass found unnamed, never every record on the disk. After a roll on a disk whose files are all named, the
// first scoped list reads its own records alone. Over the Archil fakes: nothing leaves this process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve, withEnv, writableTree } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const { saveArchilSettings } = await import("../dist/archil-settings.js");

const REGION = "aws-us-east-1";
const FAKE_ARCHIL = "fake-test-key-archil-up-0001";
const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";
const UNSET = ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_SEAL_KEY", "AGENTRUN_UPLOAD_RETENTION"];

test("Mode 2: a restarted server's first scoped GET /v2/files reads its own workspace's records, not every file's", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ARCHIL_API_KEY: FAKE_ARCHIL }, ["ARCHIL_API_KEY", ...UNSET]);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "uploads-index-restart-"));
  t.after(() => writableTree(dir).then(() => rm(dir, { recursive: true, force: true })));
  const data = join(dir, "agents");
  const disks = new Map();
  const diskOf = (id) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    return disks.get(id);
  };
  const control = archilControlFetch({ region: REGION });
  /** A server process on `data`, API-only and scoped, over the one set of fake disks. */
  const start = () => serve(t, { data, runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"], archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) } });
  const headers = (workspace) => ({ authorization: `Bearer ${SCOPED}`, "agentrun-workspace": workspace });
  const upload = async (server, workspace, path) => {
    const res = await fetch(`${server.url}/v2/files?path=${encodeURIComponent(path)}`, { method: "POST", headers: { ...headers(workspace), "content-type": "text/plain" }, body: path });
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    return body.file.file_id;
  };

  const first = await start();
  await saveArchilSettings(first.store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const mine = [await upload(first, W1, "a.txt"), await upload(first, W1, "b.txt")];
  for (let n = 0; n < 30; n++) await upload(first, W2, `other/${n}.txt`);
  await first.close();

  const [uploads] = [...disks.values()].filter((disk) => [...disk.files.keys()].some((key) => key.endsWith("/file.json")));
  assert.ok(uploads, "the uploads disk keeps the files");
  const recordReads = () => uploads.calls.filter((call) => call.op === "getRange" && call.key.endsWith("/file.json")).length;

  const second = await start();
  const before = recordReads();
  const res = await fetch(`${second.url}/v2/files`, { headers: headers(W1) });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body.files.map((file) => file.file_id).sort(), [...mine].sort());
  assert.equal(recordReads() - before, mine.length, "its own two records, not all 32");
});
