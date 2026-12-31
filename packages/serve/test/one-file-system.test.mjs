// A run on its agent's one folder (AGENTRUN_ONE_FILE_SYSTEM; workspace/run-places.ts): its shell and its relative paths
// start in the agent's folder, which every run of the agent has, and what is only this run's is in a folder of its own
// inside it, at the place the server keeps any run's. The answer is the start's, kept for the run's life. A copied
// computer holds the run's folder alone, so nothing changes there; nor does anything with the switch off.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { fetchDownloads } from "@parcha/pi-browser";
import { environmentLine, subagentFolderNote } from "../dist/environment.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { downloadsInto, uploadsFrom } from "../dist/tools.js";
import { agentFolder, runFolder, sourceSnapshotsFolder } from "../dist/workspace/paths.js";
import { mountedKey, mountsOf, placed, placesEnv, placesOf } from "../dist/workspace/run-places.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { answerText } from "../dist/workspace/executors.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { runnerGate, verdictOf } from "./gate-support.mjs";
import { agent, serve, whenFree, withEnv } from "./support.mjs";
import { firings } from "./trigger-support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const held = async () => true;
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function dataDir() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-one-folder-")));
  dirs.push(dir);
  return dir;
}

/** A sandbox made at the run's first call of it. */
function madeAtUse() {
  let made = false;
  return { made: () => made, make: async () => ((made = true), "box"), starting: async () => {}, setUp: () => {} };
}

/** A run's hands on a computer that binds what its Workspace says it mounts. */
async function handsOf(data, runId, { sync, lazy } = {}) {
  const opened = await openRunWorkspace({ mode: 1, agentId: "helper", runId, data, log: () => {}, mounts: "agent" });
  const mount = await opened.workspace.mountSpec();
  const computer = realProcesses(fakeComputer(mount.path), mount.path);
  const run = await runHands(opened.workspace, { kind: "sandbox", computer, check: { readBackOf, ...(sync ? { sync } : {}) }, ...(lazy ? { lazy: madeAtUse() } : {}) }, { mode: 1, context: ctx, places: opened.places });
  return { ...run, computer, mount, places: opened.places, sh: async (command) => answerText(await run.executors.bash({ command }, {})), read: async (path) => run.executors.read({ path }, {}) };
}

test("the places: with the agent's folder mounted the run starts at its top; with the whole disk mounted, in the agent's folder under it", () => {
  const at = placesOf("helper", "r1", "agent");
  assert.deepEqual(at, { root: "/workspace", cwd: "/workspace", run: "/workspace/runs/r1/work" });
  const whole = placesOf("helper", "r1", "workspace");
  const folder = mountedKey("helper", "agent");
  assert.match(folder, /^agents\/helper-[0-9a-f]{16}$/);
  assert.deepEqual([mountedKey("helper", "workspace"), whole], ["", { root: "/workspace", cwd: `/workspace/${folder}`, run: `/workspace/${folder}/runs/r1/work` }]);
  // A path is the agent's folder's, or any other inside what is mounted, and never one outside it.
  assert.equal(placed("notes.md", whole), `${whole.cwd}/notes.md`);
  assert.equal(placed("../../skills/a.md", whole), "/workspace/skills/a.md");
  assert.equal(placed("/scratch/run/notes.md", whole, ["/scratch/run"]), `${whole.cwd}/notes.md`, "a CLI's own working directory is the agent's folder to it");
  assert.equal(placed("/etc/passwd", whole), undefined);
  assert.equal(placed("../../../etc/passwd", whole), undefined);
});

test("two runs of one agent start in its folder, each with a folder of its own: temporary files and long outputs apart, and one's end leaves the other's", async () => {
  const data = dataDir();
  const one = await handsOf(data, "r1");
  const two = await handsOf(data, "r2");
  assert.deepEqual(one.mount, { kind: "bind", path: agentFolder(data, "helper") }, "the agent's folder is mounted, no other agent's");
  assert.equal(one.cwd, "/workspace");
  assert.equal(await one.sh("echo \"$AGENTRUN_RUN_FOLDER $TMPDIR\""), "/workspace/runs/r1/work /workspace/runs/r1/work/.agentrun/tmp\n");
  assert.equal(one.computer.calls.findLast(([method]) => method === "process.start")[1].cwd, "/workspace", "a command starts in the agent's folder");
  assert.equal(await two.sh("echo \"$AGENTRUN_RUN_FOLDER $TMPDIR\""), "/workspace/runs/r2/work /workspace/runs/r2/work/.agentrun/tmp\n");

  await one.sh("echo kept > notes.md; echo mine > runs/r1/work/report.md; echo t > runs/r1/work/.agentrun/tmp/t");
  assert.equal(readFileSync(join(agentFolder(data, "helper"), "notes.md"), "utf8"), "kept\n");
  assert.equal(readFileSync(join(runFolder(data, "helper", "r1"), "report.md"), "utf8"), "mine\n", "the server finds the run's files where it keeps any run's");
  assert.equal(answerText(await two.read("notes.md")), "kept\n", "a relative path is the agent's folder's");
  assert.equal(answerText(await two.read("/workspace/runs/r1/work/report.md")), "mine\n", "an agent reads its other runs' files");

  const long = await two.sh("seq 1 5000");
  const full = long.match(/Full output: (\S+)$/)?.[1];
  assert.ok(full?.startsWith("/workspace/runs/r2/work/.agentrun/output/"), long.slice(-200));
  assert.match(answerText(await two.executors.read({ path: full, offset: 5000 }, {})), /^5000\n/);

  await one.sweep(held);
  assert.deepEqual(readdirSync(join(runFolder(data, "helper", "r1"), ".agentrun")), []);
  assert.ok(existsSync(join(runFolder(data, "helper", "r2"), full.slice("/workspace/runs/r2/work/".length))), "the other run's output stays");
  assert.ok(existsSync(join(agentFolder(data, "helper"), "notes.md")), "and what the agent keeps");
});

for (const lazy of [false, true]) {
  test(`a background command starts in the agent's folder and is told the run's own, as any command is, in a sandbox that ${lazy ? "starts at the first call" : "is there"}`, async () => {
    const data = dataDir();
    const run = await handsOf(data, "r1", { lazy });
    const start = async (cwd) => {
      const { handle } = await run.hands.processes.start({ argv: ["bash", "-c", "echo \"$PWD $AGENTRUN_RUN_FOLDER $TMPDIR $GIT_CEILING_DIRECTORIES\""], cwd });
      void handle;
      return run.computer.calls.findLast(([method]) => method === "process.start")[1];
    };
    const started = await start(".");
    assert.equal(started.cwd, "/workspace");
    assert.deepEqual(started.env, { TMPDIR: "/workspace/runs/r1/work/.agentrun/tmp", ...placesEnv(run.places) });
  });
}

test("git called in a run's folder takes no repository lying above it; in a folder of the agent's it finds the agent's own", async () => {
  const data = dataDir();
  const { sh, mount } = await handsOf(data, "r1");
  // The fake computer runs on this machine, so its names are told as this machine's.
  const here = (names) => names.replaceAll("/workspace", mount.path);
  const ceiling = (await sh("printf %s \"$GIT_CEILING_DIRECTORIES\"")).trim();
  assert.equal(ceiling, "/workspace/runs/r1:/workspace/runs");
  await sh("git init -q . && mkdir -p src");
  const top = (folder) => sh(`cd ${folder} && GIT_CEILING_DIRECTORIES='${here(ceiling)}' git rev-parse --show-toplevel 2>&1; true`);
  assert.match(await top("runs/r1/work"), /not a git repository/);
  assert.equal((await top("src")).trim(), mount.path);
  assert.equal(placesEnv(placesOf("helper", "r1", "workspace")).GIT_CEILING_DIRECTORIES, ["/runs/r1", "/runs", "", null].map((below) => (below === null ? "/workspace" : below === "" ? "/workspace/agents" : `/workspace/${mountedKey("helper", "agent")}${below}`)).join(":"));
});

test("the file tools write in the agent's folder and in the run's, refuse a path outside what is mounted, and keep the run's skills from being changed", async () => {
  const data = dataDir();
  const run = await handsOf(data, "r1");
  const write = async (path) => run.executors.write({ path, content: "x\n" }, {});
  for (const [path, on] of [["a/new.md", join(agentFolder(data, "helper"), "a", "new.md")], ["/workspace/runs/r1/work/out.md", join(runFolder(data, "helper", "r1"), "out.md")]]) {
    answerText(await write(path));
    assert.equal(readFileSync(on, "utf8"), "x\n", path);
  }
  for (const path of ["/etc/x.md", "../x.md", "/workspace/runs/r1/work/.agents/skills/a/SKILL.md", "runs/r1/work/.agents/skills/a/SKILL.md"]) {
    const refused = await write(path);
    assert.ok(refused.isError === true || refused.error !== undefined, `${path} is refused: ${JSON.stringify(refused)}`);
  }
  // A link that leads out of the agent's folder on this machine is not followed by the server's own reads.
  writeFileSync(join(data, "server-only"), "fake-test-key");
  symlinkSync(join(data, "server-only"), join(agentFolder(data, "helper"), "link"));
  assert.ok(!answerText(await run.read("link")).includes("fake-test-key"));
});

test("a copied computer has no such places: the run starts in its own folder, as any run does", async () => {
  const data = dataDir();
  const opened = await openRunWorkspace({ mode: 1, agentId: "helper", runId: "r1", data, log: () => {}, mounts: "agent" });
  const root = runFolder(data, "helper", "r1");
  mkdirSync(root, { recursive: true });
  const computer = realProcesses(fakeComputer(root, { readBack: { kind: "bind", path: agentFolder(data, "helper") } }), root);
  const run = await runHands(opened.workspace, { kind: "sandbox", computer, check: { readBackOf, sync: true } }, { mode: 1, context: ctx, places: opened.places });
  assert.equal(run.places, undefined);
  assert.equal(answerText(await run.executors.bash({ command: "echo \"$TMPDIR [$AGENTRUN_RUN_FOLDER]\"" }, {})), "/workspace/.agentrun/tmp []\n");
});

for (const how of ["with no computer", "on a copied computer"]) {
  test(`a run on its agent's one folder ${how} works in its own folder: a file's whole path on this machine is that file`, async () => {
    const data = dataDir();
    const opened = await openRunWorkspace({ mode: 1, agentId: "helper", runId: "r1", data, log: () => {}, mounts: "agent" });
    const own = runFolder(data, "helper", "r1");
    const copied = how === "with no computer" ? undefined : { kind: "sandbox", computer: realProcesses(fakeComputer(own, { readBack: { kind: "bind", path: agentFolder(data, "helper") } }), own), check: { readBackOf, sync: true } };
    const run = await runHands(opened.workspace, copied, { mode: 1, context: ctx, places: opened.places });
    assert.equal(run.cwd, copied ? "/workspace" : own);
    await run.executors.write({ path: join(own, "report.md"), content: "whole" }, {});
    assert.equal(readFileSync(join(own, "report.md"), "utf8"), "whole");
    assert.equal(answerText(await run.executors.read({ path: "report.md" }, {})), "whole");
    assert.deepEqual(readdirSync(own).filter((name) => !name.startsWith(".")), ["report.md"], "nothing at a path of the agent's folder inside the run's");
  });
}

test("on an Archil disk a run whose computer copies starts in its agent's folder; one whose computer mounts starts in its own", async () => {
  const handsWith = async (check, readBack) => {
    const disk = new FakeArchilDisk();
    const root = dataDir();
    mkdirSync(join(root, "runs/r1/work"), { recursive: true });
    const opened = await openRunWorkspace({ mode: 2, ...mountsOf({ oneFileSystem: "agent" }, true), agentId: "helper", runId: "r1", log: () => {}, redact: Object.assign((words) => words, { heldValues: () => [] }), archil: { disk, region: "aws-us-east-1", token: async () => "fake" } });
    const computer = realProcesses(fakeComputer(root, { readBack: readBack(await opened.workspace.mountSpec()) }), root);
    const run = await runHands(opened.workspace, { kind: "sandbox", computer, check: { readBackOf, ...check } }, { mode: 2, context: ctx, places: opened.places });
    return { run, pwd: answerText(await run.executors.bash({ command: "pwd; echo $AGENTRUN_RUN_FOLDER" }, {})), root };
  };
  const copied = await handsWith({ sync: true, epoch: 1 }, () => ({ kind: "sync", epoch: 1 }));
  assert.equal(copied.run.places?.run, "/workspace/runs/r1/work");
  assert.ok(copied.pwd.includes("/workspace/runs/r1/work"), copied.pwd);
  await copied.run.executors.write({ path: "notes.md", content: "x" }, {});
  assert.equal(readFileSync(join(copied.root, "notes.md"), "utf8"), "x");
  const mounted = await handsWith({ epoch: 1 }, ({ token: _, ...spec }) => ({ ...spec, epoch: 1, exclusive: true }));
  assert.equal(mounted.run.places, undefined);
});

test("a save under the run's inputs is refused by each of its names; a folder called inputs elsewhere is the agent's to write", async () => {
  const places = placesOf("helper", "r1", "workspace");
  const gate = runnerGate({ settings: { web_save: { permission: "allow" } }, harness: "pi", root: "/workspace", places, tools: ["read", "web_save"] });
  const said = (path) => verdictOf(gate, "web_save", { url: "https://example.com/page", path });
  for (const path of ["inputs/a.html", `${places.run}/inputs/a.html`]) assert.match(await said(path), /is in inputs\/, the folder of the files given to this run/, path);
  for (const path of [`${places.cwd}/inputs/a.html`, "pages/a.html", `${places.cwd}/runs/r2/work/inputs/a.html`]) assert.equal(await said(path), "allow", path);
});

test("what an agent is told: one text for a lead and its helpers, with whole paths; the disk's name only where it is mounted", () => {
  const now = new Date("2026-11-16T03:00:00Z");
  const whole = placesOf("helper", "r1", "workspace");
  const said = environmentLine(now, "UTC", whole.cwd, undefined, whole);
  assert.ok(said.includes(`you start in your own folder, ${whole.cwd}, and file paths are relative to it. It stays between runs, and the whole workspace at /workspace is yours to use.`), said);
  assert.ok(said.includes(`Put files that are only about this run in ${whole.run} (in commands $AGENTRUN_RUN_FOLDER).`), said);
  assert.ok(said.includes("Don't write passwords or keys into files."), said);
  const words = said.slice(said.indexOf("you start in"));
  assert.ok(subagentFolderNote(whole.cwd, "/scratch/run", whole).includes(words));
  const own = placesOf("helper", "r1", "agent");
  assert.ok(!environmentLine(now, "UTC", own.cwd, undefined, own).includes("whole workspace"));
});

test("the launch keeps what the start gave the run to mount, and another word reads as none", () => {
  const base = { input: { content: "hi" }, title: "t", place: { mode: "runner" } };
  const kept = (oneFileSystem) => readLaunchBody(launchBody({ ...base, oneFileSystem })).oneFileSystem;
  assert.deepEqual([kept("agent"), kept("workspace"), kept(undefined), readLaunchBody({ ...launchBody(base), one_file_system: true }).oneFileSystem], ["agent", "workspace", undefined, undefined]);
  assert.deepEqual([launchBody(base), { ...launchBody(base), one_file_system: "another" }].map((body) => readLaunchBody(body).oneFileSystemUnread), [undefined, true]);
  assert.deepEqual([mountsOf({ oneFileSystem: "agent" }, false), mountsOf({}, false), mountsOf({}, true), mountsOf({ oneFileSystem: "agent" }, true)], [{ mounts: "agent" }, {}, {}, { copies: true }]);
});

for (const on of [undefined, "1"]) {
  test(`a run started with the switch ${on ? "on works on its agent's one folder" : "off keeps to its own folder"}, whatever the runner is set to`, { timeout: 60_000 }, async (t) => {
    withEnv(t, { AGENTRUN_ONE_FILE_SYSTEM: on, AGENTRUN_TOOL_ADMISSION_V1: "1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const { api, data, store } = await serve(t, { runner: false });
    assert.equal((await whenFree(() => api("POST", "/agents", agent("helper")))).status, 201);
    const started = await api("POST", "/agents/helper/runs", { input: { content: "hi" } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const body = (await store.runs.launch(started.body.run_id)).body;
    assert.equal(body.one_file_system, on ? "agent" : undefined);
    const read = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.deepEqual([Object.hasOwn(read, "one_file_system"), read.one_file_system], [on !== undefined, on ? "agent" : undefined], "the run's own view says it, only where it is so");
    if (on) {
      // A host's own caller may be no member of the workspace: this server can't tell, so that run mounts its folder alone.
      const hosted = await api("POST", "/agents/helper/runs", { input: { content: "hi" }, host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" } });
      assert.equal(hosted.status, 202, JSON.stringify(hosted.body));
      assert.equal((await store.runs.launch(hosted.body.run_id)).body.one_file_system, undefined);
      // An agent that had a synced project: the copies still lie beside its runs, so its runs keep to their own folders.
      assert.equal((await whenFree(() => api("POST", "/agents", agent("synced")))).status, 201);
      mkdirSync(sourceSnapshotsFolder(data, "synced"), { recursive: true });
      const synced = await api("POST", "/agents/synced/runs", { input: { content: "hi" } });
      assert.equal((await store.runs.launch(synced.body.run_id)).body.one_file_system, undefined);
      // Whether they are there can't be told: as if they were.
      assert.equal((await whenFree(() => api("POST", "/agents", agent("unsure")))).status, 201);
      const copies = sourceSnapshotsFolder(data, "unsure");
      mkdirSync(dirname(dirname(copies)), { recursive: true });
      writeFileSync(dirname(copies), "");
      const unsure = await api("POST", "/agents/unsure/runs", { input: { content: "hi" } });
      assert.equal((await store.runs.launch(unsure.body.run_id)).body.one_file_system, undefined);
      // A trigger's run is a run as any other.
      for (const source of [{ kind: "schedule", every_s: 86_400 }, { kind: "webhook" }]) {
        const made = await api("POST", "/triggers", { source, target: { kind: "start_run", agent_id: "helper", input: { content: "hi" }, max_cost_usd: 0.5 } });
        assert.equal(made.status, 201, JSON.stringify(made.body));
        await api("POST", `/triggers/${made.body.id}/fire`, undefined, { "idempotency-key": "now" });
        const [fired] = await firings(api, made.body.id, 1);
        assert.equal(fired.status, "started", JSON.stringify(fired));
        assert.equal((await store.runs.launch(fired.run_id)).body.one_file_system, "agent", source.kind);
      }
    }
  });
}

test("a run's rows name a file in its own folder as its files are listed, and one elsewhere in the agent's folder by its whole path", async (t) => {
  const store = await openSqliteStore({ dataDir: dataDir(), role: "server" });
  t.after(() => store.close());
  await store.agents.create({ id: "helper", name: "Helper" }, { id: "rev-1", kind: "agentic", body: {} });
  await store.runs.create({ id: "r1", agentId: "helper", revisionId: "rev-1" }, { body: { input: { content: "Save it" } } });
  const own = "/workspace/runs/r1/work/media/cat.png";
  const saves = [own, "runs/r1/work/media/cat.png", "./runs/r1/work/media/cat.png", "/workspace/shared/cat.png", "/workspace/runs/r2/work/cat.png", "media/cat.png"];
  const entries = saves.flatMap((path, at) => [
    { id: 2 * at + 1, conversationId: 1, kind: KINDS.callStart, data: { callId: `c${at}`, tool: "web_save", input: { url: "https://example.com/cat.png", path }, cwd: "/scratch/r1", at: 1000 * at } },
    { id: 2 * at + 2, conversationId: 1, kind: KINDS.callEnd, data: { callId: `c${at}`, status: "done", output: JSON.stringify({ ok: true, path }), at: 1000 * at + 1 } },
  ]);
  const rows = await runTimeline(store, "r1", ctx, { settled: true }, { entries });
  assert.deepEqual(rows.filter((row) => row.kind === "phase").map((row) => row.path), ["media/cat.png", "media/cat.png", "media/cat.png", ...saves.slice(3)]);
});

test("the browser names a file it saves by the path the run's file tools open it at, and takes that path for an upload", async (t) => {
  const work = Object.assign(localWorkspace(dataDir()), { at: "/workspace/runs/r1/work" });
  const file = { name: "report.pdf", sizeBytes: 3, modifiedAt: null };
  const provider = { downloads: { list: async () => [file], read: async () => (async function* () { yield Buffer.from("one"); })() } };
  const fetched = await fetchDownloads({ provider, ref: { id: "s1", tag: "t" }, session: "s1", workspace: downloadsInto(work) });
  assert.deepEqual([fetched.fetched.map((one) => one.path), fetched.manifest], [["/workspace/runs/r1/work/downloads/report.pdf"], "/workspace/runs/r1/work/downloads/manifest.json"]);
  const files = uploadsFrom(work, 100, () => "application/pdf");
  for (const path of [fetched.fetched[0].path, "downloads/report.pdf"]) assert.equal(Buffer.from((await files.resolve(path)).bytes).toString(), "one", path);
  assert.deepEqual(await files.write("shots/home.png", Buffer.from("two")), { path: "/workspace/runs/r1/work/shots/home.png" });
  for (const path of ["/workspace/runs/r2/work/downloads/report.pdf", "/workspace/runs/r1/work/../x"]) assert.ok("refused" in (await files.resolve(path)), path);
});
