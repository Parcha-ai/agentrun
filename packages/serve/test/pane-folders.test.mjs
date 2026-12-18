// EXPERIMENTAL (pane-folders.ts, pane-names.ts paneFoldersOn): where the operator lets an agent have more than one live
// pane (AGENTRUN_PANES_PER_AGENT above 1), each pane name has a folder of its own, wt/<agent>/<name>, that outlives its
// pane. DELETE /agents/{agent_id}/panes/{name} removes it once the pane has ended, never main's; the janitor removes one
// idle past its keep, never a live or stopping pane's. Unset, every pane mounts the agent's one folder, as before.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";

const { agentDirName, agentWorkspaceKey, paneFolderKey, paneFoldersKey } = await import("../dist/workspace/paths.js");
const { claimedPaneFolder, deleteAgentPane, localPaneFolders, PANE_REMOVER_RENEW_MS, PANE_REMOVER_SKEW_MS, PANE_REMOVER_STALE_MS, sweepPaneFolders } = await import("../dist/pane-folders.js");
const { archilWorkspace } = await import("../dist/workspace/index.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { syncMetaOf } = await import("../dist/workspace/archil.js");
const { storedFolder } = await import("../dist/workspace/synced-folder.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { agent, scratch, serve, withEnv } = await import("./support.mjs");
const { schemaProblems } = await import("./schema-support.mjs");
const { agentWithRevision, storeOn, T0 } = await import("./store-helpers.mjs");
const { PaneRemoving } = await import("../dist/store/index.js");

const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
/** A fake docker first on PATH (agent-workspace.test.mjs's): a pane's agent has a sandbox computer, never started here. */
async function fakeDocker(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
}

const boxed = (id) => agent(id, { computer: { kind: "sandbox", provider: "docker" } });
const DAY = 86_400_000;
/** What a remover writes in its marker (pane-folders.ts markerText). */
const markerText = (token) => `pane folder removal ${token}\n`;

/** A server with `env` and agent `coder`, and its pane starts, folders and deletes. */
async function coder(t, env) {
  await fakeDocker(t);
  withEnv(t, env, env.AGENTRUN_PANES_PER_AGENT === undefined ? ["AGENTRUN_PANES_PER_AGENT"] : []);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const start = async (name) => {
    const made = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex", ...(name ? { pane_name: name } : {}) });
    assert.equal(made.status, 202, JSON.stringify(made.body));
    return made.body.run_id;
  };
  const folderOf = (name) => join(server.data, "disk", "wt", agentDirName("coder"), name);
  const remove = (name) => server.api("DELETE", `/agents/coder/panes/${name}`);
  const end = async (runId) => {
    const claim = await server.store.claim(runId, "runner-t");
    assert.ok(claim, `${runId} claimed`);
    await server.store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  };
  return { server, start, folderOf, remove, end };
}

test("named folders on: the listing names each pane's own folder; DELETE is refused while the pane is live or stopping and for main, removes an ended pane's folder and name, and is 404 for an unknown name", { timeout: 120_000 }, async (t) => {
  const { server, start, folderOf, remove, end } = await coder(t, { AGENTRUN_PANES_PER_AGENT: "4" });
  const main = await start();
  const featX = await start("feat-x");
  assert.equal((await server.store.runs.launch(featX)).body.pane_folders, true, "the start's choice is kept in its launch, for its runner");
  const listed = await server.api("GET", "/agents/coder/panes");
  assert.deepEqual(listed.body.panes.map((one) => [one.name, one.folder]).sort(), [["feat-x", `wt/${agentDirName("coder")}/feat-x`], ["main", agentWorkspaceKey("coder")]]);
  assert.equal(listed.body.max_panes, 4);
  // What the pane left there, its exec spill folder beside it.
  await mkdir(join(folderOf("feat-x"), ".git"), { recursive: true });
  await writeFile(join(folderOf("feat-x"), "x.txt"), "x");
  await mkdir(`${folderOf("feat-x")}.exec-out`, { recursive: true });

  const doc = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
  const declared = doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].pane_not_deletable;
  const live = await remove("feat-x");
  assert.deepEqual([live.status, live.body.error?.code, live.body.error?.details], [409, "pane_not_deletable", { reason: "live", run_id: featX }], JSON.stringify(live.body));
  assert.deepEqual(schemaProblems(doc, declared, live.body.error.details), []);
  assert.ok(existsSync(join(folderOf("feat-x"), "x.txt")), "a live pane's folder is kept");
  // Claimed and asked to stop: still stopping until its runner ends it.
  const claim = await server.store.claim(featX, "runner-t");
  await server.store.command(featX, { kind: "stop", body: {} });
  const stopping = await remove("feat-x");
  assert.deepEqual([stopping.status, stopping.body.error?.code, stopping.body.error?.details, stopping.body.error?.retryable], [409, "pane_not_deletable", { reason: "stopping", run_id: featX }, true], JSON.stringify(stopping.body));
  assert.ok(existsSync(join(folderOf("feat-x"), "x.txt")), "a stopping pane's folder is kept");
  await server.store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });

  const removed = await remove("feat-x");
  assert.equal(removed.status, 204, JSON.stringify(removed.body));
  assert.deepEqual([existsSync(folderOf("feat-x")), existsSync(`${folderOf("feat-x")}.exec-out`)], [false, false], "the folder and its spill folder are gone");
  assert.deepEqual((await server.store.runs.keptPanes("coder")).map((one) => one.name), ["main"], "the name is forgotten");
  // An unknown name: its own code, in words that are never the router's (a client tells "no such pane" from "an earlier
  // server, no such route" by them).
  const unknown = await remove("feat-x");
  assert.deepEqual([unknown.status, unknown.body.error?.code], [404, "pane_not_found"], JSON.stringify(unknown.body));
  assert.doesNotMatch(unknown.body.error.message, /^no route/);
  assert.deepEqual(schemaProblems(doc, doc.components.schemas.Error, unknown.body), []);

  const ofMain = await remove("main");
  assert.deepEqual([ofMain.status, ofMain.body.error?.code, ofMain.body.error?.details], [409, "pane_not_deletable", { reason: "main" }]);
  await end(main);
  assert.equal((await remove("main")).status, 409, "main's folder is the agent's workspace, ended or not");
  for (const name of ["nope", "Feat_X"]) assert.deepEqual([(await remove(name)).status, (await remove(name)).body.error?.code], [404, "pane_not_found"], name);
  // An agent that is not there: the route's own 404, and a folder left under its name is not removed through it.
  await mkdir(join(server.data, "disk", "wt", agentDirName("nobody"), "feat-x"), { recursive: true });
  const nobody = await server.api("DELETE", "/agents/nobody/panes/feat-x");
  assert.deepEqual([nobody.status, nobody.body.error?.code], [404, "not_found"], JSON.stringify(nobody.body));
  assert.ok(existsSync(join(server.data, "disk", "wt", agentDirName("nobody"), "feat-x")));
  // The name starts again, a new pane in a fresh folder.
  assert.notEqual(await start("feat-x"), featX);
});

/** A sandbox of run `runId` its runner made (store computer_intervals), its delete not answered yet. */
const boxOf = (store, runId, providerId) => store.computerIntervals.opened({ runId, provider: "docker", providerId, kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt: Date.now() });

test("named folders on, a local agent none of whose panes has a folder yet (no wt/<agent>): DELETE of an unknown name is 404, an ended pane that never opened its workspace is deleted (204); a root that can't be read is 424", { timeout: 120_000 }, async (t) => {
  const { server, start, folderOf, remove } = await coder(t, { AGENTRUN_PANES_PER_AGENT: "4" });
  const wt = join(server.data, "disk", "wt");
  const root = join(wt, agentDirName("coder"));
  assert.equal(existsSync(root), false);
  const unknown = await remove("nope");
  assert.deepEqual([unknown.status, unknown.body.error?.code], [404, "pane_not_found"], JSON.stringify(unknown.body));
  // The names the server gives its own folders are no new pane's.
  for (const name of ["work", "exec-out"]) {
    const refused = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex", pane_name: name });
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.fields?.[0]?.field, refused.body.error?.fields?.[0]?.reason], [422, "input_invalid", "pane_name", "not_allowed"], JSON.stringify(refused.body));
  }
  // A pane that failed before its runner opened its workspace: no folder, and no wt/<agent> at all.
  const failed = await start("feat-x");
  const claim = await server.store.claim(failed, "runner-t");
  await server.store.runs.update(claim, { state: "failed", summary: "the sandbox did not start" });
  const removed = await remove("feat-x");
  assert.equal(removed.status, 204, JSON.stringify(removed.body));
  assert.deepEqual((await server.store.runs.keptPanes("coder")).map((one) => one.name), [], "the name is forgotten");
  // A root that is there and can't be opened as a folder: the disk can't be read, never a 404.
  await mkdir(wt, { recursive: true });
  await writeFile(root, "not a folder");
  const unreadable = await remove("nope");
  assert.deepEqual([unreadable.status, unreadable.body.error?.code], [424, "upstream_failed"], JSON.stringify(unreadable.body));
  // A root this process may not look up (EACCES): 424 too. Root reads any folder, so only another user sees this.
  if (process.getuid?.() !== 0) {
    await rm(root);
    await mkdir(folderOf("feat-y"), { recursive: true });
    await chmod(wt, 0o000);
    t.after(() => chmod(wt, 0o755).catch(() => undefined));
    const denied = await remove("nope");
    await chmod(wt, 0o755);
    assert.deepEqual([denied.status, denied.body.error?.code], [424, "upstream_failed"], JSON.stringify(denied.body));
  }
});

test("named folders on: DELETE of a pane that has ended while its sandbox is still being let go is refused, retryable, its folder untouched; once the release is recorded it goes", { timeout: 120_000 }, async (t) => {
  const { server, start, folderOf, remove } = await coder(t, { AGENTRUN_PANES_PER_AGENT: "4" });
  const featX = await start("feat-x");
  await mkdir(join(folderOf("feat-x"), ".git"), { recursive: true });
  await writeFile(join(folderOf("feat-x"), "x.txt"), "x");
  const claim = await server.store.claim(featX, "runner-t");
  await boxOf(server.store, featX, "box-1");
  // The pane's stop: its end is written before its sandbox's release answers (runner/pane-loop.ts makeBox).
  await server.store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const early = await remove("feat-x");
  assert.deepEqual([early.status, early.body.error?.code, early.body.error?.details, early.body.error?.retryable], [409, "pane_not_deletable", { reason: "stopping", run_id: featX }, true], JSON.stringify(early.body));
  const doc = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
  assert.deepEqual(schemaProblems(doc, doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].pane_not_deletable, early.body.error.details), []);
  assert.ok(existsSync(join(folderOf("feat-x"), "x.txt")), "the folder is untouched");
  assert.deepEqual((await server.store.runs.keptPanes("coder")).map((one) => one.name), ["feat-x"], "the name is not taken");
  // The provider's delete answered: the release is recorded, and the folder goes.
  await server.store.computerIntervals.ended("docker", "box-1", Date.now());
  const removed = await remove("feat-x");
  assert.equal(removed.status, 204, JSON.stringify(removed.body));
  assert.equal(existsSync(folderOf("feat-x")), false);
});

test("named folders off (AGENTRUN_PANES_PER_AGENT unset): a named pane's start keeps no folder choice, the listing names the agent's one folder, and DELETE removes nothing (404)", { timeout: 120_000 }, async (t) => {
  const { server, start, folderOf, remove, end } = await coder(t, {});
  const featX = await start("feat-x");
  assert.equal((await server.store.runs.launch(featX)).body.pane_folders, undefined, "its runner mounts the agent's one folder, as before");
  const listed = await server.api("GET", "/agents/coder/panes");
  assert.deepEqual([listed.body.panes.map((one) => [one.name, one.folder]), listed.body.max_panes], [[["feat-x", agentWorkspaceKey("coder")]], 1]);
  await end(featX);
  await mkdir(folderOf("feat-x"), { recursive: true });
  const refused = await remove("feat-x");
  assert.deepEqual([refused.status, refused.body.error?.code], [404, "pane_not_found"], JSON.stringify(refused.body));
  assert.doesNotMatch(refused.body.error.message, /^no route/);
  assert.match(refused.body.error.message, /AGENTRUN_PANES_PER_AGENT is 1/);
  assert.ok(existsSync(folderOf("feat-x")), "nothing removed");
  assert.deepEqual((await server.store.runs.keptPanes("coder")).map((one) => one.name), ["feat-x"], "nothing forgotten");
});

test("the janitor removes a named folder idle past its keep whose pane has ended (or that has none), its spill folder with it; a live or stopping pane's folder, and one used within the keep, are left", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const pane = (id, name) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name, max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const end = async (id) => {
    const claim = await store.claim(id, "runner-a");
    await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  };
  await pane("run-old", "feat-old");
  await end("run-old");
  await pane("run-live", "feat-live");
  await pane("run-stop", "feat-stop");
  await store.claim("run-stop", "runner-a");
  await store.command("run-stop", { kind: "stop", body: {} });
  // Ended ten days after the others: its end is its last use.
  clock.now = T0 + 10 * DAY;
  await pane("run-recent", "feat-recent");
  await end("run-recent");
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  const old = new Date(T0 - 30 * DAY);
  for (const name of ["feat-old", "feat-old.exec-out", "feat-live", "feat-stop", "feat-recent", "orphan", "fresh"]) {
    await mkdir(join(root, name, "src"), { recursive: true });
    await utimes(join(root, name), old, old);
  }
  const fresh = new Date(T0 + 10 * DAY);
  await utimes(join(root, "fresh"), fresh, fresh);
  // Its folder untouched for long, its checkout used lately (a disk's file API lists folders with no time).
  await mkdir(join(root, "busy", ".git"), { recursive: true });
  await writeFile(join(root, "busy", ".git", "index"), "");
  await utimes(join(root, "busy", ".git", "index"), fresh, fresh);
  await utimes(join(root, "busy"), old, old);
  // No time at all, and no pane: its age is unknown, so it is never old.
  await mkdir(join(root, "ageless"), { recursive: true });
  await utimes(join(root, "ageless"), 0, 0);

  const swept = await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 15 * DAY });
  assert.deepEqual(swept.sort(), ["agent-1/feat-old", "agent-1/orphan"]);
  const left = ["feat-old", "feat-old.exec-out", "feat-live", "feat-stop", "feat-recent", "orphan", "fresh", "busy", "ageless"].filter((name) => existsSync(join(root, name)));
  assert.deepEqual(left, ["feat-live", "feat-stop", "feat-recent", "fresh", "busy", "ageless"], "a live or stopping pane's folder, one used within the keep, and one of no known age stay");
  assert.deepEqual((await store.runs.keptPanes("agent-1")).map((one) => one.name), ["feat-live", "feat-recent", "feat-stop"], "the removed pane's name is forgotten");
  // An agent whose folders are not there yet: nothing to sweep.
  await agentWithRevision(store, "agent-2", "rev-2");
  assert.deepEqual(await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 15 * DAY }), []);
});

test("the janitor leaves an old folder whose ended pane's sandbox is still being let go, and removes it once the release is recorded", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  await store.runs.create({ id: "run-x", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const claim = await store.claim("run-x", "runner-a");
  await boxOf(store, "run-x", "box-x");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(join(root, "feat-x", "src"), { recursive: true });
  const old = new Date(T0 - 30 * DAY);
  await utimes(join(root, "feat-x"), old, old);
  const sweep = () => sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 30 * DAY });
  assert.deepEqual([await sweep(), existsSync(join(root, "feat-x"))], [[], true], "its sandbox still mounts it");
  await store.computerIntervals.ended("docker", "box-x", T0 + 1);
  assert.deepEqual([await sweep(), existsSync(join(root, "feat-x"))], [["agent-1/feat-x"], false]);
});

test("DELETE takes the name only while it is still the run whose end and release it checked: a pane of the name started and stopped meanwhile is refused, retryable, its folder untouched, until its own sandbox is let go", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const env = { AGENTRUN_PANES_PER_AGENT: "4" };
  const pane = (id) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const stopped = async (id) => {
    const claim = await store.claim(id, "runner-a");
    await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  };
  await pane("run-x");
  await stopped("run-x");
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(join(root, "feat-x"), { recursive: true });
  await writeFile(join(root, "feat-x", "x.txt"), "x");
  // Between the delete's checks of run-x and its take of the name: a new pane of feat-x starts, opens a sandbox and stops.
  let moved = false;
  const folders = async (agentId) => {
    if (!moved) {
      moved = true;
      await pane("run-y");
      const claim = await store.claim("run-y", "runner-a");
      await boxOf(store, "run-y", "box-y");
      await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
    }
    return localPaneFolders(data)(agentId);
  };
  await assert.rejects(deleteAgentPane({ store, env, folders }, "agent-1", "feat-x"), (e) => e.code === "pane_not_deletable" && e.extra.retryable === true && JSON.stringify(e.extra.details) === JSON.stringify({ reason: "stopping", run_id: "run-y" }));
  assert.ok(existsSync(join(root, "feat-x", "x.txt")), "run-y's folder is untouched");
  assert.deepEqual([(await store.runs.keptPanes("agent-1")).map((one) => one.runId), await store.runs.removingPanes("agent-1")], [["run-y"], []], "the name is still run-y's, not taken");
  // Asked again, the delete checks run-y: its sandbox still mounts the folder, then it is let go.
  await assert.rejects(deleteAgentPane({ store, env, folders }, "agent-1", "feat-x"), (e) => e.code === "pane_not_deletable" && e.extra.details.run_id === "run-y");
  await store.computerIntervals.ended("docker", "box-y", Date.now());
  await deleteAgentPane({ store, env, folders }, "agent-1", "feat-x");
  assert.equal(existsSync(join(root, "feat-x")), false);
});

test("an Archil pane folder's delete removes its sync.json beside it, never another name's: the name started again finds no link a synced claim recorded, and its regular files stay regular", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const disk = new FakeArchilDisk();
  const folders = archilWorkspace(disk, paneFoldersKey("agent-1"));
  const paneOf = () => archilWorkspace(disk, paneFolderKey("agent-1", "feat-x"));
  await store.runs.create({ id: "run-x", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  // What a synced claim of feat-x left: its checkout, and in its sync.json a link `latest` (an exec made it; the disk's
  // file API lists it as a file). feat-y's sync.json beside it is another pane's.
  await paneOf().write("latest", "tool.sh");
  await folders.write("feat-x.sync.json", JSON.stringify({ modes: {}, links: { latest: "tool.sh" } }));
  await folders.write("feat-y.sync.json", JSON.stringify({ modes: {}, links: { other: "x" } }));
  assert.deepEqual((await storedFolder(paneOf().syncStore())).linkObjects, ["latest"], "the recorded link takes the listed file for a link");
  await deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: async () => folders }, "agent-1", "feat-x");
  assert.deepEqual([await folders.stat("feat-x"), await folders.stat("feat-x.sync.json")], [undefined, undefined]);
  assert.notEqual(await folders.stat("feat-y.sync.json"), undefined, "another name's sync.json is kept");
  // The name again: a regular file at that path is a file, and no link is recorded.
  await paneOf().write("latest", "a regular file");
  const stored = await storedFolder(paneOf().syncStore());
  assert.deepEqual([stored.linkObjects, stored.meta.links, stored.entries.map((one) => [one.path, one.type])], [[], {}, [["latest", "file"]]]);
});

test("a symlinked wt/<agent> is never followed: DELETE is 424 and the janitor passes it by, the folders it points at untouched and the name not taken", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  await store.runs.create({ id: "run-x", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const outside = join(data, "outside");
  await mkdir(join(outside, "feat-x"), { recursive: true });
  await writeFile(join(outside, "feat-x", "keep.txt"), "k");
  await mkdir(join(outside, "orphan"), { recursive: true });
  const old = new Date(T0 - 30 * DAY);
  await utimes(join(outside, "feat-x"), old, old);
  await utimes(join(outside, "orphan"), old, old);
  await mkdir(join(data, "disk", "wt"), { recursive: true });
  await symlink(outside, join(data, "disk", "wt", agentDirName("agent-1")));
  await assert.rejects(deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: localPaneFolders(data) }, "agent-1", "feat-x"), (e) => e.code === "upstream_failed" && e.status === 424);
  const log = [];
  assert.deepEqual(await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 30 * DAY, log: (line) => log.push(line) }), []);
  assert.deepEqual([existsSync(join(outside, "feat-x", "keep.txt")), existsSync(join(outside, "orphan"))], [true, true], "nothing it points at is removed");
  assert.deepEqual(await store.runs.removingPanes("agent-1"), [], "the name is not taken");
  assert.match(log.join("\n"), /link/);
});

test("the janitor removes a sync.json left beside no folder whose pane has ended or is gone once it is old, and leaves one whose pane is live or whose sandbox is still being let go", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const pane = (id, name) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name, max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  await pane("run-gone", "feat-gone");
  const goneClaim = await store.claim("run-gone", "runner-a");
  await store.runs.update(goneClaim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await pane("run-live", "feat-live");
  await pane("run-held", "feat-held");
  const heldClaim = await store.claim("run-held", "runner-a");
  await boxOf(store, "run-held", "box-held");
  await store.runs.update(heldClaim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(root, { recursive: true });
  const old = new Date(T0 - 30 * DAY);
  for (const name of ["feat-gone", "orphan", "feat-live", "feat-held"]) {
    await writeFile(join(root, `${name}.sync.json`), JSON.stringify({ modes: {}, links: { latest: "tool.sh" } }));
    await utimes(join(root, `${name}.sync.json`), old, old);
  }
  const swept = await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 30 * DAY });
  assert.deepEqual(swept.sort(), ["agent-1/feat-gone", "agent-1/orphan"]);
  assert.deepEqual(["feat-gone", "orphan", "feat-live", "feat-held"].filter((name) => existsSync(join(root, `${name}.sync.json`))), ["feat-live", "feat-held"]);
});

test("two DELETEs of one name at once: one removes, the other is refused (retryable) and lets nothing go, so no new pane of the name starts until that removal ends, and the new pane's work survives it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const env = { AGENTRUN_PANES_PER_AGENT: "4" };
  const pane = (id) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  await pane("run-x");
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(join(root, "feat-x", "src"), { recursive: true });
  await writeFile(join(root, "feat-x", "old.txt"), "old");
  const plain = localPaneFolders(data);
  // DELETE A, held at the removal of the folder itself while DELETE B runs and a new pane of the name is asked for.
  let during;
  const slowed = async (agentId) => {
    const folders = await plain(agentId);
    const remove = folders.remove.bind(folders);
    folders.remove = async (path, options) => {
      // The folder itself, renamed to the remover's tombstone (pane-folders.ts removeFolder).
      if (path.startsWith("feat-x.removing-") && during === undefined) {
        during = {};
        during.b = await deleteAgentPane({ store, env, folders: plain }, "agent-1", "feat-x").then(() => "removed", (e) => e);
        during.start = await pane("run-new").then(() => "started", (e) => e);
        // A pane the name started meanwhile works in its folder at once.
        if (during.start === "started") {
          await mkdir(join(root, "feat-x"), { recursive: true });
          await writeFile(join(root, "feat-x", "new.txt"), "new");
        }
      }
      return remove(path, options);
    };
    return folders;
  };
  await deleteAgentPane({ store, env, folders: slowed }, "agent-1", "feat-x");
  if (during.start === "started") assert.ok(existsSync(join(root, "feat-x", "new.txt")), "the new pane's work survives the first delete's removal");
  assert.ok(during.b?.code === "pane_not_deletable" && during.b.extra.retryable === true && during.b.extra.details.reason === "stopping" && during.b.extra.details.run_id === "run-x", `the second delete is refused, retryable, naming the run whose folder is being removed: ${during.b?.message ?? during.b}`);
  assert.ok(during.start instanceof PaneRemoving, "no pane of the name starts while its folder is removed");
  assert.equal(existsSync(join(root, "feat-x")), false);
  // The name again: its new pane's work stays.
  await pane("run-new");
  await mkdir(join(root, "feat-x"), { recursive: true });
  await writeFile(join(root, "feat-x", "new.txt"), "new");
  assert.deepEqual([existsSync(join(root, "feat-x", "new.txt")), await store.runs.removingPanes("agent-1")], [true, []]);
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => one.runId), ["run-new"]);
});

/** Agent-1's store with its settings seen through `hooks` (get, replaceIf), for deleteAgentPane's deps. */
function storeWith(store, hooks) {
  const settings = new Proxy(store.settings, { get(target, key) {
    if (hooks[key]) return (...args) => hooks[key](target, ...args);
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return { runs: store.runs, computerIntervals: store.computerIntervals, settings };
}

/** A pane feat-x of agent-1 that has ended, its folder holding old.txt; `pane` starts another of the name. */
async function endedFeatX(t) {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const pane = (id) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  await pane("run-x");
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(join(root, "feat-x", "src"), { recursive: true });
  await writeFile(join(root, "feat-x", "old.txt"), "old");
  return { store, data, root, pane, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: localPaneFolders(data) };
}

/** DELETE of agent-1's feat-x whose remover (A) stalls at its `at`-th read of its hold, which goes stale there: `during`
 *  runs then (another remover, B, may take it over), and A reads its hold before it (still its own) or after. */
async function stalledDelete(store, folders, at, readFirst, during) {
  const key = "pane.remover.feat-x.agent-1";
  let reads = 0;
  const stalled = storeWith(store, {
    get: async (target, asked) => {
      if (asked !== key || ++reads !== at) return target.get(asked);
      const value = await target.get(asked);
      assert.ok(await target.replaceIf(key, value, { ...value, at: value.at - PANE_REMOVER_STALE_MS - PANE_REMOVER_SKEW_MS - 1 }));
      await during();
      return readFirst ? value : target.get(asked);
    },
  });
  return deleteAgentPane({ store: stalled, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders }, "agent-1", "feat-x").then(() => "removed", (e) => e);
}

// Reads of A's hold: 1 and 2 before its spill folder and sync.json (not there), 3 before the folder, 4 after its marker
// is written in it, 5 after the folder is renamed to A's tombstone.
for (const stranded of [false, true]) {
  test(stranded
    ? "a later pane's folder a stalled remover renamed, whose path is taken again before it can rename it back, stays in the tombstone and is never removed: it holds no marker of that remover, and the janitor keeps it"
    : "a remover that stalls past its hold after marking the folder, is taken over by another that finishes, and then resumes, removes nothing of the pane started since: that folder holds no marker of its own, so it is renamed back at once (within moments) and the remover stops (424)", async (t) => {
    const { store, root, pane, folders } = await endedFeatX(t);
    const mine = await folders("agent-1");
    const stat = mine.stat.bind(mine);
    // Stranded: something is made at the path between the rename and the rename back.
    mine.stat = async (path) => {
      if (stranded && /^feat-x\.removing-[^/]+\/\.removing-/.test(path)) {
        await mkdir(join(root, "feat-x"));
        await writeFile(join(root, "feat-x", "other.txt"), "o");
      }
      return stat(path);
    };
    const gap = {};
    const poll = () => {
      const there = existsSync(join(root, "feat-x"));
      if (!there && gap.from === undefined) gap.from = performance.now();
      if (there && gap.from !== undefined && gap.to === undefined) gap.to = performance.now();
      if (!gap.done) setImmediate(poll);
    };
    let b;
    const a = await stalledDelete(store, async () => mine, 4, true, async () => {
      b = await deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders }, "agent-1", "feat-x").then(() => "removed", (e) => e);
      await pane("run-new");
      await mkdir(join(root, "feat-x"), { recursive: true });
      await writeFile(join(root, "feat-x", "new.txt"), "new");
      poll();
    });
    gap.done = true;
    assert.equal(b, "removed", "the second remover took the stale hold over and finished");
    assert.ok(a.status === 424 && /was a later pane's by then/.test(a.message), String(a.message));
    assert.equal(existsSync(join(root, "feat-x", "old.txt")), false);
    if (!stranded) {
      assert.ok(existsSync(join(root, "feat-x", "new.txt")), "the new pane's work survives the first remover's resumption");
      assert.deepEqual((await readdir(root)).sort(), ["feat-x"], "no tombstone left");
      // Milliseconds on an idle machine; the bound leaves room for a loaded one.
      assert.ok(gap.to - gap.from < 200, `the folder was away ${gap.to - gap.from} ms`);
      return;
    }
    assert.match(a.message, /kept as feat-x\.removing-/);
    const [tomb] = (await readdir(root)).filter((one) => one.startsWith("feat-x.removing-"));
    assert.ok(existsSync(join(root, tomb, "new.txt")) && existsSync(join(root, "feat-x", "other.txt")));
    const said = [];
    assert.deepEqual(await sweepPaneFolders({ store, folders, keepMs: 14 * DAY, now: () => Date.now() + 30 * DAY, log: (line) => said.push(line) }), []);
    assert.ok(existsSync(join(root, tomb, "new.txt")) && said.some((line) => line.includes(`${tomb} of agent agent-1 is kept`)), said.join("\n"));
  });
}

for (const started of [false, true]) {
  test(started
    ? "a remover whose hold goes stale after it renamed the folder, while another finishes and a new pane of the name is made before its folder is: it renames nothing back to that pane, which begins empty, and the janitor clears its tombstone"
    : "a remover whose hold goes stale after it renamed the folder, while another finishes the removal: it renames nothing back (the name is no longer taken for that removal), the deleted pane's files never come back at the path, and the janitor clears its tombstone", async (t) => {
    const { store, root, pane, folders } = await endedFeatX(t);
    let b;
    const a = await stalledDelete(store, folders, 5, false, async () => {
      b = await deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders }, "agent-1", "feat-x").then(() => "removed", (e) => e);
      if (started) await pane("run-new");
    });
    assert.deepEqual([b, a.status, existsSync(join(root, "feat-x"))], ["removed", 424, false], String(a.message));
    const [tomb] = await readdir(root);
    assert.match(tomb, /^feat-x\.removing-/);
    assert.deepEqual(await sweepPaneFolders({ store, folders, keepMs: 14 * DAY, now: () => Date.now() + 30 * DAY }), [`agent-1/${tomb}`]);
    if (!started) await pane("run-new");
    assert.deepEqual([await readdir(root), (await store.runs.livePanes("agent-1")).map((one) => one.runId)], [[], ["run-new"]], "the new pane begins with no folder");
  });
}

test("a stalled remover tells a later pane's sync.json from the one it removes by the run it names, not its bytes: one with the same modes and links survives at its path", async (t) => {
  const { store, folders, start, deps } = await archilFeatX(t, { region: undefined, noExec: false });
  const meta = (runId) => JSON.stringify({ modes: {}, links: {}, run_id: runId });
  await folders.write("feat-x.sync.json", meta("run-x"));
  let b;
  const a = await stalledDelete(store, deps.folders, 2, true, async () => {
    b = await deleteAgentPane(deps, "agent-1", "feat-x").then(() => "removed", (e) => e);
    await start();
    await folders.write("feat-x.sync.json", meta("run-x2"));
  });
  assert.deepEqual([b, a.status], ["removed", 424], String(a.message));
  assert.equal(Buffer.from(await folders.read("feat-x.sync.json")).toString(), meta("run-x2"), "the new pane's sync.json is where it was");
  assert.deepEqual((await folders.list("")).map((one) => one.name), ["feat-x.sync.json"]);
});

test("a marker a remover left in a folder it never renamed never shows in the checkout's git status, is cleared by the next claim or the janitor, and does not stand for a later remover's; a user's file of a marker's name stays", async (t) => {
  const { store, root, env, folders } = await endedFeatX(t);
  const dir = join(root, "feat-x");
  execFileSync("git", ["init", "-q", dir]);
  const work = localWorkspace(dir);
  await claimedPaneFolder(work, store.settings, "agent-1", "feat-x");
  const token = `${Date.now()}-${randomUUID()}`;
  const stray = join(dir, `.removing-${token}`);
  await writeFile(stray, markerText(token));
  // Named as a marker, but not what a remover writes: the user's, never removed.
  const users = join(dir, `.removing-1-${randomUUID()}`);
  await writeFile(users, "my notes");
  // A file of the name deeper in is the user's: it shows.
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", ".removing-x"), "mine");
  const status = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
  assert.ok(!status.includes(stray.slice(dir.length + 1)) && status.includes("sub/.removing-x"), status);
  assert.deepEqual([await sweepPaneFolders({ store, folders, keepMs: 14 * DAY, now: () => Date.now() }), existsSync(stray), existsSync(users)], [[], false, true]);
  await writeFile(stray, markerText(token));
  await claimedPaneFolder(work, store.settings, "agent-1", "feat-x");
  assert.deepEqual([existsSync(stray), existsSync(users)], [false, true]);
  await writeFile(stray, markerText(token));
  await deleteAgentPane({ store, env, folders }, "agent-1", "feat-x");
  assert.deepEqual(await readdir(root), []);
});

test("a tombstone whose removal is cut short keeps its remover's marker to the last: the delete is 424, and the janitor finishes it", async (t) => {
  const { store, root, env, folders } = await endedFeatX(t);
  await writeFile(join(root, "feat-x", "b.txt"), "b");
  const mine = await folders("agent-1");
  const remove = mine.remove.bind(mine);
  mine.remove = async (path, options) => {
    if (/^feat-x\.removing-[^/]+\/src$/.test(path)) throw new Error("the disk failed");
    return remove(path, options);
  };
  await assert.rejects(deleteAgentPane({ store, env, folders: async () => mine }, "agent-1", "feat-x"), (e) => e.status === 424 && /the disk failed/.test(e.message));
  const [tomb] = await readdir(root);
  assert.deepEqual([(await readdir(join(root, tomb))).sort(), await store.runs.removingPanes("agent-1")], [[tomb.slice("feat-x".length), "src"], ["feat-x"]]);
  assert.deepEqual((await sweepPaneFolders({ store, folders, keepMs: 14 * DAY, now: () => Date.now() + 30 * DAY })).sort(), [`agent-1/feat-x`, `agent-1/${tomb}`]);
  assert.deepEqual([await readdir(root), await store.runs.removingPanes("agent-1")], [[], []]);
});

test("a rename whose outcome is not known (it moved the folder, its answer was lost) keeps the name taken and its hold until stale: a start of the name is refused, the janitor waits, then finishes the tombstone by its own token", async (t) => {
  const { store, disk, folders, start, deps } = await archilFeatX(t, { region: undefined, noExec: false });
  const exec = disk.exec.bind(disk);
  let lost = false;
  disk.exec = async (request) => {
    const answer = await exec(request);
    if (!lost && request.command.includes("mv -T")) {
      lost = true;
      throw new Error("the exec's answer could not be read");
    }
    return answer;
  };
  await assert.rejects(deleteAgentPane(deps, "agent-1", "feat-x"), (e) => e.status === 424);
  await assert.rejects(start(), (e) => e instanceof PaneRemoving);
  const key = "pane.remover.feat-x.agent-1";
  const held = await store.settings.get(key);
  assert.ok(held?.token, "the hold stands");
  const tombs = async () => (await folders.list("")).map((one) => one.name).filter((one) => one.startsWith("feat-x.removing-"));
  const sweep = () => sweepPaneFolders({ store, folders: deps.folders, keepMs: 14 * DAY, now: () => Date.now() + 30 * DAY });
  assert.deepEqual([await sweep(), (await tombs()).length], [[], 1], "the janitor passes a held name and its tombstone by");
  assert.ok(await store.settings.replaceIf(key, held, { ...held, at: held.at - PANE_REMOVER_STALE_MS - PANE_REMOVER_SKEW_MS - 1 }));
  assert.equal((await sweep()).length, 2, "once stale: the name let go and the tombstone removed");
  assert.deepEqual([await tombs(), await store.runs.removingPanes("agent-1")], [[], []]);
  await start();
});

test("a remover whose hold's renewal fails stops before its next step: the folder stays, and the name stays taken until a delete asked again finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { store, root, env, folders } = await endedFeatX(t);
  const key = "pane.remover.feat-x.agent-1";
  let reads = 0;
  const failing = storeWith(store, {
    get: async (target, asked) => {
      const value = await target.get(asked);
      if (asked === key && ++reads === 1) t.mock.timers.tick(PANE_REMOVER_RENEW_MS);
      return value;
    },
    replaceIf: async (target, asked, from, to) => {
      if (asked === key) throw new Error("the store is down");
      return target.replaceIf(asked, from, to);
    },
  });
  await assert.rejects(deleteAgentPane({ store: failing, env, folders }, "agent-1", "feat-x"), (e) => e.status === 424);
  assert.ok(existsSync(join(root, "feat-x", "old.txt")), "nothing removed after the failed renewal");
  assert.deepEqual([(await readdir(root)).sort(), await store.runs.removingPanes("agent-1")], [["feat-x"], ["feat-x"]]);
  await deleteAgentPane({ store, env, folders }, "agent-1", "feat-x");
  assert.deepEqual([existsSync(join(root, "feat-x")), await store.runs.removingPanes("agent-1")], [false, []]);
});

test("the janitor removes a tombstone that holds its remover's marker, which no remover holds, once it is as old as an idle folder's keep, and leaves a young one, one whose remover still holds its name, and one whose marker is a file of its name only", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  const tomb = (path, at) => `${path}.removing-${at}-${randomUUID()}`;
  const orphan = tomb("feat-x", T0);
  const young = tomb("feat-z", T0 + 25 * DAY);
  const heldToken = `${T0}-${randomUUID()}`;
  const held = `feat-y.removing-${heldToken}`;
  const forged = tomb("feat-w", T0);
  for (const name of [orphan, young, held, forged]) {
    await mkdir(join(root, name, "src"), { recursive: true });
    await writeFile(join(root, name, "src", "f"), "f");
    // Its remover's marker, written in the folder before its rename (removeFolder); forged's is a file of its name only.
    const marker = name.slice(name.indexOf(".removing-"));
    await writeFile(join(root, name, marker), name === forged ? "a user's file" : markerText(marker.slice(".removing-".length)));
  }
  await store.settings.putIfAbsent("pane.remover.feat-y.agent-1", { token: heldToken, at: Date.now() });
  const swept = await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 30 * DAY });
  assert.deepEqual(swept, [`agent-1/${orphan}`]);
  assert.deepEqual((await readdir(root)).sort(), [held, young, forged].sort());
});

test("a pane an earlier build named work spills into the folder of one named exec-out: deleting work while exec-out has not ended is refused (409, retryable) and exec-out's files stay; once it has ended, work goes and exec-out's folder stays; deleting exec-out while work is live is refused the same way", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const env = { AGENTRUN_PANES_PER_AGENT: "4" };
  const folders = localPaneFolders(data);
  const pane = (id, name) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name, max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const end = async (id) => store.runs.update(await store.claim(id, "runner-a"), { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  for (const [name, file] of [["work", "w.txt"], ["exec-out", "e.txt"]]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, file), name);
  }
  await pane("run-w", "work");
  await end("run-w");
  await pane("run-e", "exec-out");
  const refused = (runId) => (e) => e.code === "pane_not_deletable" && e.status === 409 && e.extra.retryable === true && e.extra.details.run_id === runId;
  await assert.rejects(deleteAgentPane({ store, env, folders }, "agent-1", "work"), refused("run-e"));
  assert.deepEqual([existsSync(join(root, "work", "w.txt")), existsSync(join(root, "exec-out", "e.txt")), await store.runs.removingPanes("agent-1")], [true, true, []]);
  await end("run-e");
  await deleteAgentPane({ store, env, folders }, "agent-1", "work");
  assert.deepEqual([existsSync(join(root, "work")), existsSync(join(root, "exec-out", "e.txt"))], [false, true], "work goes, exec-out's folder stays");
  // The reverse: work live again, exec-out ended.
  await pane("run-w2", "work");
  await assert.rejects(deleteAgentPane({ store, env, folders }, "agent-1", "exec-out"), refused("run-w2"));
  assert.ok(existsSync(join(root, "exec-out", "e.txt")));
});

test("a remover whose second hold (a name sharing the folder) can't be taken, the store failing, lets its first go: nothing is held or taken, and a delete asked again removes", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const env = { AGENTRUN_PANES_PER_AGENT: "4" };
  const folders = localPaneFolders(data);
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  for (const [id, name] of [["run-w", "work"], ["run-e", "exec-out"]]) {
    await mkdir(join(root, name), { recursive: true });
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name, max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
    await store.runs.update(await store.claim(id, "runner-a"), { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  }
  const failing = storeWith(store, {
    putIfAbsent: async (target, key, value) => {
      if (key === "pane.remover.exec-out.agent-1") throw new Error("the store is down");
      return target.putIfAbsent(key, value);
    },
  });
  await assert.rejects(deleteAgentPane({ store: failing, env, folders }, "agent-1", "work"), /the store is down/);
  assert.deepEqual([await store.settings.get("pane.remover.work.agent-1"), await store.runs.removingPanes("agent-1"), existsSync(join(root, "work"))], [undefined, [], true]);
  await deleteAgentPane({ store, env, folders }, "agent-1", "work");
  assert.deepEqual([existsSync(join(root, "work")), existsSync(join(root, "exec-out"))], [false, true]);
});

/** Agent-1's ended pane feat-x on a fake Archil disk (`region`: the pane folders' Workspace's), its folder holding a.txt. */
async function archilFeatX(t, { region, noExec }) {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const disk = new FakeArchilDisk();
  disk.noExec = noExec;
  const folders = archilWorkspace(disk, paneFoldersKey("agent-1"), region === undefined ? {} : { region });
  await store.runs.create({ id: "run-x", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  await store.runs.update(await store.claim("run-x", "runner-a"), { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await archilWorkspace(disk, paneFolderKey("agent-1", "feat-x")).write("a.txt", "a");
  const start = () => store.runs.create({ id: "run-x2", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  return { store, disk, folders, start, deps: { store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: async () => folders } };
}

test("an Archil disk whose region has no serverless exec removes no pane folder, and leaves the name usable: DELETE is 424 before it holds or takes the name, the janitor passes it by, and a start of the name finds its folder", async (t) => {
  const { store, disk, folders, start, deps } = await archilFeatX(t, { region: "gcp-us-central1", noExec: true });
  await assert.rejects(deleteAgentPane(deps, "agent-1", "feat-x"), (e) => e.status === 424 && e.code === "upstream_failed" && /can't be removed in this region: its Archil disk's region gcp-us-central1 has no serverless exec/.test(e.message));
  assert.deepEqual([(await store.runs.keptPanes("agent-1")).map((one) => one.name), await store.runs.removingPanes("agent-1"), await store.settings.get("pane.remover.feat-x.agent-1")], [["feat-x"], [], undefined], "the name is neither taken nor held");
  assert.deepEqual(await sweepPaneFolders({ store, folders: async () => folders, keepMs: 14 * DAY, now: () => Date.now() + 30 * DAY }), []);
  assert.deepEqual([await store.runs.removingPanes("agent-1"), disk.calls.filter((one) => one.op === "exec").length], [[], 0], "the sweep took nothing and ran nothing");
  await start();
  assert.notEqual(await folders.stat("feat-x/a.txt"), undefined);
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => one.runId), ["run-x2"], "the name starts, its folder as it was");
});

test("a removal whose first rename fails puts the name back: its hold dropped, its mark turned back into the ended pane's row (kept as before), the folder as it was, and the name starts again", async (t) => {
  // A disk whose exec fails where its region is not known to lack one: the removal's first rename fails.
  const { store, folders, start, deps } = await archilFeatX(t, { region: undefined, noExec: true });
  await assert.rejects(deleteAgentPane(deps, "agent-1", "feat-x"), (e) => e.status === 424 && /was not removed/.test(e.message));
  assert.deepEqual([await store.runs.removingPanes("agent-1"), await store.settings.get("pane.remover.feat-x.agent-1")], [[], undefined]);
  assert.deepEqual((await store.runs.keptPanes("agent-1")).map((one) => [one.name, one.runId]), [["feat-x", "run-x"]], "the ended pane is kept, its retention as before");
  assert.notEqual(await folders.stat("feat-x/a.txt"), undefined, "nothing of the folder removed");
  await start();
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => one.runId), ["run-x2"]);
});

test("a symlinked wt is never followed either: DELETE is 424 and the janitor passes it by, what it points at untouched", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  await store.runs.create({ id: "run-x", agentId: "agent-1", revisionId: "rev-1", pane: { name: "feat-x", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const outside = join(data, "outside");
  await mkdir(join(outside, agentDirName("agent-1"), "feat-x"), { recursive: true });
  await writeFile(join(outside, agentDirName("agent-1"), "feat-x", "keep.txt"), "k");
  const old = new Date(T0 - 30 * DAY);
  await utimes(join(outside, agentDirName("agent-1"), "feat-x"), old, old);
  await mkdir(join(data, "disk"), { recursive: true });
  await symlink(outside, join(data, "disk", "wt"));
  await assert.rejects(deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: localPaneFolders(data) }, "agent-1", "feat-x"), (e) => e.code === "upstream_failed" && e.status === 424);
  assert.deepEqual(await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => T0 + 30 * DAY }), []);
  assert.ok(existsSync(join(outside, agentDirName("agent-1"), "feat-x", "keep.txt")));
  assert.deepEqual(await store.runs.removingPanes("agent-1"), []);
});

test("a pane an earlier build named work keeps its sync.json where the disk's helper put it (beside its parent, sync.json): its delete removes that, and the name started again reads no link", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const disk = new FakeArchilDisk();
  const folders = archilWorkspace(disk, paneFoldersKey("agent-1"));
  const paneOf = () => archilWorkspace(disk, paneFolderKey("agent-1", "work"));
  await store.runs.create({ id: "run-w", agentId: "agent-1", revisionId: "rev-1", pane: { name: "work", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const claim = await store.claim("run-w", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await paneOf().write("latest", "tool.sh");
  // Written where a synced claim of the pane writes it: syncMetaOf of its root.
  await folders.write(syncMetaOf(paneFolderKey("agent-1", "work")).slice(paneFoldersKey("agent-1").length + 1), JSON.stringify({ modes: {}, links: { latest: "tool.sh" } }));
  assert.deepEqual((await storedFolder(paneOf().syncStore())).linkObjects, ["latest"]);
  await deleteAgentPane({ store, env: { AGENTRUN_PANES_PER_AGENT: "4" }, folders: async () => folders }, "agent-1", "work");
  assert.equal(await paneOf().syncStore().readMeta(), undefined, "its sync.json is gone");
  await paneOf().write("latest", "a regular file");
  const stored = await storedFolder(paneOf().syncStore());
  assert.deepEqual([stored.linkObjects, stored.meta.links], [[], {}]);
});

test("a name taken for its folder's removal refuses every start of it until the removal ends, so no pane mounts a folder under removal; a removal cut short is finished by the janitor, whatever its age", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const data = await scratch(t);
  const pane = (id, name) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", pane: { name, max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  await pane("run-x", "feat-x");
  assert.equal(await store.runs.forgetPane("agent-1", "feat-x"), "live", "a pane that has not ended is never taken");
  const claim = await store.claim("run-x", "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  assert.equal(await store.runs.forgetPane("agent-1", "feat-x"), "taken");
  assert.deepEqual([(await store.runs.keptPanes("agent-1")).map((one) => one.name), await store.runs.removingPanes("agent-1")], [[], ["feat-x"]]);
  await assert.rejects(pane("run-x2", "feat-x"), (error) => error instanceof PaneRemoving && error.paneName === "feat-x");
  assert.equal(await store.runs.get("run-x2"), undefined, "the refused start wrote no run");
  await pane("run-y", "feat-y");
  // A take that read an earlier run of the name takes nothing once another run has it, ended or not.
  const yClaim = await store.claim("run-y", "runner-a");
  await store.runs.update(yClaim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  assert.equal(await store.runs.forgetPane("agent-1", "feat-y", "run-older"), "live");
  assert.equal(await store.runs.forgetPane("agent-1", "feat-y", null), "live", "a read of no row is stale once the name has one");
  assert.deepEqual(await store.runs.removingPanes("agent-1"), ["feat-x"]);
  // The removal was cut short (its folder still there, used a moment ago): the janitor finishes it and lets the name go.
  const root = join(data, "disk", "wt", agentDirName("agent-1"));
  await mkdir(join(root, "feat-x", "src"), { recursive: true });
  const swept = await sweepPaneFolders({ store, folders: localPaneFolders(data), keepMs: 14 * DAY, now: () => Date.now() });
  assert.deepEqual([swept, existsSync(join(root, "feat-x")), await store.runs.removingPanes("agent-1")], [["agent-1/feat-x"], false, []]);
  await pane("run-x3", "feat-x");
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => one.name).sort(), ["feat-x"], "the name starts again once its folder is gone");
});

test("an agent's purge removes its named panes' folders with it", { timeout: 120_000 }, async (t) => {
  const { server, start, folderOf, end } = await coder(t, { AGENTRUN_PANES_PER_AGENT: "4" });
  await end(await start("feat-x"));
  await mkdir(join(folderOf("feat-x"), "src"), { recursive: true });
  assert.equal((await server.api("POST", "/agents/coder/archive")).status, 200);
  const purged = await server.api("DELETE", "/agents/coder");
  assert.equal(purged.status, 204, JSON.stringify(purged.body));
  assert.equal(existsSync(join(server.data, "disk", "wt", agentDirName("coder"))), false);
});
