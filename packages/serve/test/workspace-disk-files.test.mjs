// The workspace disk's files through the server (GET and PUT /v2/workspace/disk/files[/{path}], workspace-disk-files.ts):
// read anywhere on the disk, every pane's folder too; written under desk/ and agents/<agent>/ alone; and GET
// /v2/workspace/disk naming each agent's folder. Over the fake control plane and fake disks; nothing leaves this process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { launchBody } from "../dist/run-launch.js";
import { keptKeyOf, leftPaths, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { agentFolderKey, agentInstructionsKey, DESK_SEED } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { serve, withEnv } from "./support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

const KEY = "fake-archil-account-key-0004";

async function setup(t) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const control = archilControlFetch({ region: "aws-us-east-1", strict: true });
  const disks = new Map();
  const makeDisk = (options) => {
    if (!disks.has(options.disk)) disks.set(options.disk, Object.assign(new FakeArchilDisk(), { id: options.disk }));
    return disks.get(options.disk);
  };
  const server = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  await saveArchilSettings(server.store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  /** A raw request: its status, text and parsed JSON (when it is). */
  const raw = async (method, path, body) => {
    const res = await fetch(`${server.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { "content-type": "text/markdown" }) }, ...(body === undefined ? {} : { body }) });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  return { ...server, control, disks, raw };
}

test("files of a workspace's disk: none before it is made; then people's files are read, listed and written, and every pane's folder is read", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  assert.equal((await env.raw("GET", "/workspace/disk/files")).status, 404, "no disk yet");
  assert.match((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, /POST \/v2\/workspace\/disk/);

  const agent = await env.api("POST", "/agents", { definition: { version: 1, name: "Billing", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  const agentId = agent.body.agent_id;
  const made = await env.api("POST", "/workspace/disk");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const view = await env.api("GET", "/workspace/disk");
  assert.deepEqual(view.body.workspace_disk.agents, [{ agent_id: agentId, folder: agentInstructionsKey(agentId).replace(/AGENTS\.md$/, ""), instructions: agentInstructionsKey(agentId) }]);

  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, DESK_SEED);
  const wrote = await env.raw("PUT", "/workspace/disk/files/desk/AGENTS.md", "Use pnpm.\n");
  assert.equal(wrote.status, 200, wrote.text);
  assert.equal(wrote.json.path, "desk/AGENTS.md");
  assert.equal(wrote.json.size_bytes, 10);
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, "Use pnpm.\n");
  const agentFile = `/workspace/disk/files/${agentInstructionsKey(agentId)}`;
  assert.equal((await env.raw("PUT", agentFile, "You own billing.\n")).status, 200);
  assert.equal((await env.raw("PUT", "/workspace/disk/files/desk/notes/plan.md", "# Plan\n")).status, 200, "a deeper file under desk/");
  // A JSON body is {content}, as the console sends its writes; anything else in it is refused.
  const fromConsole = await env.api("PUT", "/workspace/disk/files/desk/AGENTS.md", { content: "From the console.\n" });
  assert.equal(fromConsole.status, 200, JSON.stringify(fromConsole.body));
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, "From the console.\n");
  for (const body of [{ content: 5 }, { content: "x", mode: "append" }, {}]) assert.equal((await env.api("PUT", "/workspace/disk/files/desk/AGENTS.md", body)).status, 422, JSON.stringify(body));
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, "From the console.\n", "a refused body writes nothing");
  // A media type's case is no part of it (RFC 9110): Application/JSON is a JSON body too, never its wrapper as the file.
  const cased = await fetch(`${env.baseUrl}/workspace/disk/files/desk/AGENTS.md`, { method: "PUT", headers: { authorization: `Bearer ${env.token}`, "content-type": "Application/JSON; charset=UTF-8" }, body: JSON.stringify({ content: "Cased.\n" }) });
  assert.equal(cased.status, 200, await cased.text());
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).text, "Cased.\n");

  const listed = await env.api("GET", "/workspace/disk/files");
  assert.deepEqual(listed.body.files.map((file) => file.path), ["desk/AGENTS.md", "desk/notes/plan.md", agentInstructionsKey(agentId)], "desk/ first, then agents/, each by path");
  assert.equal(listed.body.truncated, false);

  // A pane's folder, as its box wrote it: read and listed, never written here.
  const disk = env.disks.get(made.body.workspace_disk.disk_id);
  await disk.putObject("wt/pane-a/src/app.ts", Buffer.from("export {};\n"));
  assert.equal((await env.raw("GET", "/workspace/disk/files/wt/pane-a/src/app.ts")).text, "export {};\n");
  assert.deepEqual((await env.api("GET", "/workspace/disk/files?under=wt/pane-a")).body.files.map((file) => file.path), ["wt/pane-a/src/app.ts"]);
  // A query value is decoded once, by the URL: a folder whose name holds a % is listed as itself.
  await disk.putObject("desk/100%/note.md", Buffer.from("n\n"));
  await disk.putObject("desk/100/note.md", Buffer.from("m\n"));
  assert.deepEqual((await env.api("GET", `/workspace/disk/files?under=${encodeURIComponent("desk/100%")}`)).body.files.map((file) => file.path), ["desk/100%/note.md"]);
  assert.deepEqual((await env.api("GET", `/workspace/disk/files?under=${encodeURIComponent("desk/100%25")}`)).body.files, [], "a literal %25 names its own folder (none here), never desk/100%");
  assert.ok(!(await env.api("GET", "/workspace/disk/files")).body.files.some((file) => file.path.startsWith("wt/")), "the default list is people's files");
});

test("a write outside desk/ and an agent's folder is refused in words, and nothing is written", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const made = await env.api("POST", "/workspace/disk");
  const disk = env.disks.get(made.body.workspace_disk.disk_id);
  const before = new Set(disk.files.keys());
  const refusals = {
    "wt/pane-a/x.txt": /written by its own pane alone/,
    "repos/next/HEAD": /only the server updates/,
    "AGENTS.md": /the disk's root holds its folders only/,
    "agents/AGENTS.md": /agents\/<agent>\/<file>/,
  };
  for (const [path, words] of Object.entries(refusals)) {
    const answer = await env.raw("PUT", `/workspace/disk/files/${path}`, "x");
    assert.equal(answer.status, 403, `${path}: ${answer.text}`);
    assert.equal(answer.json.error.code, "system_file_forbidden");
    assert.equal(answer.json.error.details.reason, "not_written_here");
    assert.match(answer.json.error.message, words, path);
  }
  for (const path of ["desk/../wt/a", "desk/.git/config"]) {
    const answer = await env.raw("PUT", `/workspace/disk/files/${path}`, "x");
    assert.ok([400, 403].includes(answer.status), `${path}: ${answer.status} ${answer.text}`);
  }
  assert.deepEqual(new Set(disk.files.keys()), before, "nothing written");
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/.hidden")).status, 403, "a dot-name is not served");
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/none.md")).status, 404);
});

test("a file under desk/ or an agent's folder is deleted (204), then gone; elsewhere, a folder or a file not there is refused, and nothing is removed", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const none = await env.raw("DELETE", "/workspace/disk/files/desk/probe.sh");
  assert.equal(none.status, 404, "no disk yet");
  assert.match(none.text, /POST \/v2\/workspace\/disk/);

  const agent = await env.api("POST", "/agents", { definition: { version: 1, name: "Billing", instructions: "Answer.", skills: [], tools: [] } });
  const agentId = agent.body.agent_id;
  const made = await env.api("POST", "/workspace/disk");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const disk = env.disks.get(made.body.workspace_disk.disk_id);
  const agentFolder = agentInstructionsKey(agentId).replace(/AGENTS\.md$/, "");
  for (const path of ["desk/probe.sh", "desk/notes/plan.md", "desk/notes/keep.md", `${agentFolder}scratch.md`]) assert.equal((await env.raw("PUT", `/workspace/disk/files/${path}`, "x\n")).status, 200, path);

  for (const path of ["desk/probe.sh", "desk/notes/plan.md", `${agentFolder}scratch.md`]) {
    const gone = await env.raw("DELETE", `/workspace/disk/files/${path}`);
    assert.equal(gone.status, 204, `${path}: ${gone.text}`);
    assert.equal(gone.text, "");
    assert.equal((await env.raw("GET", `/workspace/disk/files/${path}`)).status, 404, `${path} is gone`);
    const again = await env.raw("DELETE", `/workspace/disk/files/${path}`);
    assert.equal(again.status, 404, `${path} again: ${again.text}`);
    assert.equal(again.json.error.code, "not_found");
  }
  const listed = (await env.api("GET", "/workspace/disk/files")).body.files.map((file) => file.path);
  assert.deepEqual(listed, ["desk/AGENTS.md", "desk/notes/keep.md", agentInstructionsKey(agentId)], "the rest is kept");

  // Elsewhere is refused as a write is, in the same words; a folder is no file; nothing is removed.
  await disk.putObject("wt/pane-a/x.txt", Buffer.from("pane\n"));
  await disk.putObject("repos/next/HEAD", Buffer.from("ref\n"));
  const before = new Set(disk.files.keys());
  const refusals = {
    "wt/pane-a/x.txt": /written by its own pane alone/,
    "repos/next/HEAD": /only the server updates/,
    "AGENTS.md": /the disk's root holds its folders only/,
    "agents/AGENTS.md": /agents\/<agent>\/<file>/,
  };
  for (const [path, words] of Object.entries(refusals)) {
    const answer = await env.raw("DELETE", `/workspace/disk/files/${path}`);
    assert.equal(answer.status, 403, `${path}: ${answer.text}`);
    assert.equal(answer.json.error.code, "system_file_forbidden");
    assert.equal(answer.json.error.details.reason, "not_written_here");
    assert.match(answer.json.error.message, /is not removed through the API/, path);
    assert.match(answer.json.error.message, words, path);
  }
  const folder = await env.raw("DELETE", "/workspace/disk/files/desk/notes");
  assert.equal(folder.status, 400, folder.text);
  assert.equal(folder.json.error.code, "invalid_file_path");
  for (const path of ["desk/../wt/pane-a/x.txt", "desk/.git/config"]) {
    const answer = await env.raw("DELETE", `/workspace/disk/files/${path}`);
    assert.ok([400, 403].includes(answer.status), `${path}: ${answer.status} ${answer.text}`);
  }
  assert.deepEqual(new Set(disk.files.keys()), before, "nothing removed");

  // A disk that fails (gone at Archil, here) is 424 upstream_failed in words, never a 500: its listing as much as its remove.
  disk.gone = { region: "aws-us-east-1", words: "disk not found" };
  const failed = await env.raw("DELETE", "/workspace/disk/files/desk/notes/keep.md");
  assert.equal(failed.status, 424, failed.text);
  assert.equal(failed.json.error.code, "upstream_failed");
  assert.match(failed.json.error.message, /desk\/notes\/keep\.md/);
});

test("a shared copy kept for files not saved: a confirmed change by hand is recorded, and waits (409, retryable) while that sandbox's files are being saved", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const env = await setup(t), { store } = env;
  const agentId = (await env.api("POST", "/agents", { definition: { version: 1, name: "Billing", instructions: "Answer.", skills: [], tools: [] } })).body.agent_id;
  const made = await env.api("POST", "/workspace/disk"), disk = env.disks.get(made.body.workspace_disk.disk_id);
  const { currentRevision: revisionId } = await store.agents.get(agentId);
  await store.runs.create({ id: "run-kept", agentId, revisionId }, { body: launchBody({ oneFileSystem: "agent", input: { content: "Answer." }, title: "Answer", place: { mode: "runner" } }) });
  const run = await store.runs.get("run-kept"), now = await store.sealedKeys.clock();
  const kept = { id: "c1", provider: "daytona", kind: "sandbox", name: "n", epoch: 1, started: run.startedAt, until: now + 600_000, folder: "sync" };
  await store.settings.put(keptKeyOf("run-kept"), kept);
  await store.settings.put(unsavedKeepKeyOf(agentId, "run-kept"), { id: "c1", epoch: 1 });
  const file = `${agentInstructionsKey(agentId).replace(/AGENTS\.md$/, "")}runs/run-kept/work/notes.txt`;
  const url = `/workspace/disk/files/${file}`;
  assert.equal((await env.raw("PUT", url, "mine\n")).status, 200);
  assert.deepEqual([...(await leftPaths(store.settings, "run-kept"))], ["notes.txt"]);
  await store.settings.put(keptKeyOf("run-kept"), { ...kept, taking: now, taker: { by: { runner: "r-1", incarnation: "i-1" }, until: now + 600_000, saving: true } });
  for (const method of ["PUT", "DELETE"]) {
    const answer = await env.raw(method, url, method === "PUT" ? "again\n" : undefined);
    assert.deepEqual([answer.status, answer.json.error.code, answer.json.error.retryable], [409, "home_busy", true], answer.text);
    assert.match(answer.json.error.message, /being saved right now/);
    assert.equal(Buffer.from(disk.files.get(file)).toString(), "mine\n", "nothing changed");
  }
  assert.equal((await env.raw("PUT", url.replace("notes.txt", "pending.txt"), "wait")).status, 409);
  assert.deepEqual([...(await leftPaths(store.settings, "run-kept"))], ["notes.txt"], "the refused write did not change the disk");
  assert.equal((await env.raw("PUT", "/workspace/disk/files/desk/other.md", "x\n")).status, 200, "any other file as ever");
  await store.settings.put(keptKeyOf("run-kept"), kept);
  assert.equal((await env.raw("DELETE", url)).status, 204);
  assert.deepEqual([...(await leftPaths(store.settings, "run-kept"))], ["notes.txt"]);
});

test("the fake disk enumerates its keys once per listing index generation", async (t) => {
  const disk = new FakeArchilDisk();
  disk.files.set("desk/a.txt", Buffer.from("a"));
  disk.files.set("desk/c.txt", Buffer.from("c"));
  disk.links.set("desk/link", "a.txt");
  disk.dirs.add("desk/parts");
  const scans = t.mock.method(disk.files, "keys");
  const list = async (prefix) => {
    let token;
    const keys = [];
    do {
      const page = await disk.listPage(prefix, { token });
      keys.push(...page.objects.map(({ key }) => key), ...page.commonPrefixes);
      token = page.next;
    } while (token !== undefined);
    return keys;
  };
  assert.deepEqual(await list("desk/"), ["desk/a.txt", "desk/c.txt", "desk/link", "desk/parts/"]);
  assert.deepEqual(await list("other/"), []);
  assert.equal(scans.mock.callCount(), 1, "one key enumeration across pages and prefixes");

  disk.files.set("desk/a.txt", Buffer.from("edited"));
  const page = await disk.listPage("desk/");
  assert.equal(page.objects[0].size, 6);
  assert.equal(scans.mock.callCount(), 1, "replacing file contents keeps the key index");

  const changes = [
    [() => disk.files.set("desk/b.txt", Buffer.from("b")), ["desk/a.txt", "desk/b.txt", "desk/c.txt", "desk/link", "desk/parts/"]],
    [() => disk.files.delete("desk/c.txt"), ["desk/a.txt", "desk/b.txt", "desk/link", "desk/parts/"]],
    [() => disk.dirs.add("desk/new"), ["desk/a.txt", "desk/b.txt", "desk/link", "desk/new/", "desk/parts/"]],
    [() => disk.dirs.delete("desk/parts"), ["desk/a.txt", "desk/b.txt", "desk/link", "desk/new/"]],
    [() => disk.links.set("desk/alias", "a.txt"), ["desk/a.txt", "desk/alias", "desk/b.txt", "desk/link", "desk/new/"]],
    [() => disk.links.delete("desk/link"), ["desk/a.txt", "desk/alias", "desk/b.txt", "desk/new/"]],
    [() => disk.links.clear(), ["desk/a.txt", "desk/b.txt", "desk/new/"]],
    [() => disk.dirs.clear(), ["desk/a.txt", "desk/b.txt"]],
    [() => disk.files.clear(), []],
  ];
  for (const [i, [change, names]] of changes.entries()) {
    change();
    assert.deepEqual(await list("desk/"), names);
    assert.equal(scans.mock.callCount(), i + 2, "one new enumeration per key change");
  }
});

// A disk with more agent files than a list holds (FILE_LIST_CAP, 2,000): desk/ is walked and listed first, so the cut
// falls on agents/ and desk/AGENTS.md is still listed. One sort over both roots once put agents/ first and cut desk/ away.
/** `send`'s answer, sent again after the wait it names while the server sheds it because its loop is behind (load-shed.ts,
 *  503 loop_behind), as a client does (support.mjs follow): a read right after thousands of the disk's writes can land in
 *  that window on a loaded machine. At most 10 tries. */
async function unshed(send) {
  for (let tries = 1; ; tries++) {
    const answer = await send();
    const error = answer.body?.error;
    if (answer.status !== 503 || error?.details?.reason !== "loop_behind" || tries >= 10) return answer;
    await new Promise((resolve) => setTimeout(resolve, error.retry_after_ms ?? 1000));
  }
}

test("a list cut at 2,000 files keeps desk/: desk/ first, then agents/, each by path, truncated", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const made = await env.api("POST", "/workspace/disk");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const disk = env.disks.get(made.body.workspace_disk.disk_id);
  for (let i = 0; i < 2_005; i++) await disk.putObject(`agents/many-0123456789abcdef/f${String(i).padStart(4, "0")}.txt`, Buffer.from("x\n"));
  await disk.putObject("desk/notes.md", Buffer.from("n\n"));
  const listed = await unshed(() => env.api("GET", "/workspace/disk/files"));
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const paths = listed.body.files.map((file) => file.path);
  assert.equal(paths.length, 2_000);
  assert.equal(listed.body.truncated, true);
  assert.equal(listed.body.complete, true);
  assert.deepEqual(paths.slice(0, 2), ["desk/AGENTS.md", "desk/notes.md"], "desk/ first");
  assert.deepEqual(paths.slice(2, 4), ["agents/many-0123456789abcdef/f0000.txt", "agents/many-0123456789abcdef/f0001.txt"], "then agents/, by path");
  assert.ok(!paths.includes("agents/many-0123456789abcdef/f2004.txt"), "the cut falls on agents/");
  // One folder named with `under` is listed whole when it fits.
  const underDesk = await unshed(() => env.api("GET", "/workspace/disk/files?under=desk"));
  assert.equal(underDesk.status, 200, JSON.stringify(underDesk.body));
  assert.deepEqual(underDesk.body.files.map((file) => file.path), ["desk/AGENTS.md", "desk/notes.md"]);
});

test("DELETE /v2/workspace/disk: 412 while an agent is there, archived or not; unconfirmed, the files and a launch naming the disk are refused; then it is gone", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const create = async (name) => (await env.api("POST", "/agents", { definition: { version: 1, name, instructions: "Answer.", skills: [], tools: [] } })).body.agent_id;
  const agentId = await create("Billing");
  const diskId = (await env.api("POST", "/workspace/disk")).body.workspace_disk.disk_id;
  for (const state of ["live", "archived"]) {
    if (state === "archived") assert.equal((await env.api("POST", `/agents/${agentId}/archive`)).status, 200);
    const refused = await env.api("DELETE", "/workspace/disk");
    assert.deepEqual([refused.status, refused.body.error?.code], [412, "precondition_failed"], `${state}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await env.api("DELETE", `/agents/${agentId}`)).status, 204);
  // A disk Archil keeps reading: the delete is not confirmed.
  env.control.disks.get(diskId).status = "deleting";
  const real = env.control.disks.delete.bind(env.control.disks);
  env.control.disks.delete = () => true;
  const unconfirmed = await env.api("DELETE", "/workspace/disk");
  assert.deepEqual([unconfirmed.status, unconfirmed.body.error?.code], [424, "upstream_failed"], JSON.stringify(unconfirmed.body));
  assert.equal((await env.raw("GET", "/workspace/disk/files/desk/AGENTS.md")).status, 503);
  assert.equal((await env.api("POST", "/workspace/disk")).status, 412);
  const other = await create("Other");
  const launched = await env.api("POST", `/agents/${other}/runs`, { input: { content: "Hi" }, archil_disk: { disk_id: diskId } });
  assert.deepEqual([launched.status, launched.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(launched.body));
  assert.equal((await env.api("POST", `/agents/${other}/archive`)).status, 200);
  assert.equal((await env.api("DELETE", `/agents/${other}`)).status, 204);
  env.control.disks.delete = real;
  const removed = await env.api("DELETE", "/workspace/disk");
  assert.deepEqual([removed.status, removed.body], [200, { on: true, workspace_disk: null, removed: { disk_id: diskId } }]);
});

async function makeAgentFolder(api) {
  const made = await api("POST", "/agents", { definition: { version: 1, name: "Notes", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(made.status, 201);
  return agentFolderKey(made.body.agent_id);
}

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { store, raw, api, disks } = await setup(t);
  const folder = await makeAgentFolder(api);
  const { disk_id: id } = (await api("POST", "/workspace/disk")).body.workspace_disk;
  const path = "/workspace/disk/files/" + folder + "/source-snapshots/file";
  const step = name => store.runs.diskStep(id, "copy", name, 60_000);
  const refuse = async () => {
    for (const method of ["PUT", "DELETE"]) {
      const result = await raw(method, path, method === "PUT" ? "other" : undefined);
      assert.equal(result.status, 503, result.text);
      assert.match(result.json.error.message, /try again shortly/i);
    }
    assert.equal((await raw("GET", path)).text, "original");
  };
  assert.equal((await raw("PUT", path, "original")).status, 200);
  await step("begin");
  await refuse();
  await step("own");
  await step("switch");
  await step("release");
  await refuse();
  await step("begin");
  await step("done");
  assert.equal((await raw("PUT", path, "mine")).status, 200);
  const { takeServerFiles } = await import("../dist/workspace/server-files.js");
  assert.equal((await takeServerFiles(store, disks.get(id), 60_000)).done, true);
  assert.equal((await raw("GET", path)).text, "mine");
  assert.equal((await raw("DELETE", path)).status, 204);
});

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { mkdir, readFile, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { volumeDisk } = await import("./fixtures/server-files-volume.mjs");
  const { takeServerFiles } = await import("../dist/workspace/server-files.js");
  await serverStoreOnTarget();
  const { api, raw, store, data } = await setup(t);
  const folder = await makeAgentFolder(api);
  const { disk_id: id } = (await api("POST", "/workspace/disk")).body.workspace_disk;
  const volume = join(data, "volume"), path = folder + "/source-snapshots/mine";
  await mkdir(volume);
  const disk = volumeDisk(volume, id), exec = disk.exec;
  disk.exec = async request => {
    if (request.command.split("\n", 1)[0].includes("'clean'")) {
      await mkdir(join(volume, path, ".."), { recursive: true });
      await writeFile(join(volume, path), "mine");
    }
    return exec(request);
  };
  const result = await takeServerFiles(store, disk, 60_000);
  assert.equal(result.done, true);
  assert.deepEqual(result.left, [path]);
  assert.equal(result.leftCount, 1);
  assert.equal(await readFile(join(volume, path), "utf8"), "mine");
  assert.equal((await raw("PUT", "/workspace/disk/files/desk/note", "open")).status, 200);
});
