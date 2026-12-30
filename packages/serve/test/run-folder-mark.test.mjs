// The mark of a run's folder (workspace/folder-mounted.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentFolderMounted, folderMarks, forgetAgentFolderMark, forgetFolderMark, markAgentFolder, runFolderMounted, UNMARKED_BEFORE } from "../dist/workspace/folder-mounted.js";
import { heldFilesWorkspace } from "../dist/workspace/held-files.js";
import { agentDirName } from "../dist/workspace/paths.js";
import { execMarked } from "../dist/workspace/run-workspace.js";

/** A start past that hour (the clock here is at 50). */
const LATER = 50 + 2 * 3_600_000;

function setup({ rows = [], startedAt = 100, now = 50 } = {}) {
  const map = new Map();
  let down = false;
  const settings = {
    get: async (key) => map.get(key),
    put: async (key, value) => { if (down) throw new Error("down"); map.set(key, value); },
    putIfAbsent: async (key, value) => { if (down) throw new Error("down"); if (!map.has(key)) map.set(key, value); return map.get(key); },
    replaceIf: async (key, was, value) => { if (down) throw new Error("down"); if (map.get(key) !== was) return false; map.set(key, value); return true; },
    remove: async (key) => void map.delete(key),
  };
  const store = { settings, runs: { get: async () => ({ startedAt }) }, computerIntervals: { forRun: async () => rows.map(([provider, gpuType = null, kind = "sandbox"]) => ({ provider, gpuType, kind })) } };
  return { map, store, marks: (epoch = 1) => folderMarks(settings, "r", epoch, () => now, async () => startedAt), mounted: () => runFolderMounted(store, "r"), fail: (is) => (down = is) };
}

test("files checked as read, 18", async () => {
  const env = setup();
  const marks = env.marks();
  await marks.opened();
  assert.equal(await env.mounted(), false);
  await marks.computer();
  assert.equal(await env.mounted(), true);
  await env.marks(2).opened();
  await env.marks(2).exec();
  assert.equal(await env.mounted(), true);
  await forgetFolderMark(env.store.settings, "r");
  assert.equal([...env.map.keys()].some((key) => key.includes("r") && key.endsWith(":r")), false);
});

test("files checked as read, 19", async () => {
  for (const rows of [[["daytona"]], [["modal", "A100"]], [["modal"]], [["e2b"]]]) {
    const env = setup({ rows });
    await env.marks().opened();
    assert.equal(await env.mounted(), false, rows[0].join());
  }
});

test("files checked as read, 20", async () => {
  const env = setup();
  const marks = env.marks();
  env.fail(true);
  await assert.rejects(marks.computer());
  await assert.rejects(marks.exec());
  env.fail(false);
  await marks.computer();
  assert.equal(await env.mounted(), true);
});

test("files checked as read, 21", async () => {
  const env = setup({ rows: [["e2b"]], startedAt: LATER });
  await env.marks(2).opened();
  assert.equal(await env.mounted(), true);
  for (const [rows, want] of [[[["modal"]], true], [[["daytona"]], true], [[["made-later"]], true], [[["modal", "A100"]], false], [[["docker"]], false], [[["e2b", null, "phone"]], false], [[], false]]) {
    const one = setup({ rows, startedAt: LATER });
    await one.marks(2).opened();
    assert.equal(await one.mounted(), want, JSON.stringify(rows));
  }
  const damaged = setup();
  damaged.map.set("run-folder:r", "?");
  assert.equal(await damaged.mounted(), true);
});

test("files checked as read, 22", async () => {
  assert.equal(UNMARKED_BEFORE, "sent uncounted");
  const never = setup({ rows: [["e2b"]] });
  assert.equal(await never.mounted(), "before");
  const older = setup({ rows: [["e2b"]], startedAt: 40 });
  await older.marks(2).opened();
  assert.equal(await older.mounted(), "before");
  await older.marks(3).computer();
  assert.equal(await older.mounted(), "continued");
});

test("a run begun before marks were written says so in the mark a later claim writes, and no other run does", async () => {
  for (const write of ["computer", "exec"]) {
    const months = setup({ rows: [["e2b"]], startedAt: 40 - 90 * 86_400_000 });
    assert.equal(await months.mounted(), "before");
    await months.marks(2)[write]();
    assert.equal(await months.mounted(), "continued", write);
    for (const again of ["exec", "computer"]) await months.marks(3)[again]();
    assert.equal(await months.mounted(), "continued", `${write}, and again`);
    // Its own first claim, a start past that hour, and a first claim that marked it.
    const first = setup({ rows: [["e2b"]], startedAt: 40 });
    await first.marks(1)[write]();
    assert.equal(await first.mounted(), true);
    const later = setup({ rows: [["e2b"]], startedAt: LATER });
    await later.marks(2)[write]();
    assert.equal(await later.mounted(), true);
    const marked = setup({ rows: [["e2b"]], startedAt: 40 });
    await marked.marks(1).opened();
    await marked.marks(2)[write]();
    assert.equal(await marked.mounted(), true);
  }
});

test("files checked as read, 23", async () => {
  const seen = [];
  for (const rows of [[], [["daytona", null, "desktop"]], [["daytona"]]]) {
    const env = setup({ rows });
    const marks = env.marks();
    await marks.opened();
    const ws = execMarked(heldFilesWorkspace({ exec: async (argv) => { seen.push([argv[0], env.map.get("run-folder:r")?.by]); return { code: 0 }; } }, (text) => text), marks.exec);
    assert.equal(await env.mounted(), false);
    env.fail(true);
    await assert.rejects(ws.exec(["never"], {}));
    env.fail(false);
    await ws.exec(["ls"], {});
    assert.equal(await env.mounted(), true);
  }
  assert.deepEqual(seen, Array(3).fill(["ls", "exec"]));
});

test("files checked as read, 24", async () => {
  const { map, store } = setup();
  const dir = agentDirName("a");
  assert.equal(await agentFolderMounted(store, dir), undefined);
  await markAgentFolder(store.settings, "a");
  assert.deepEqual(await agentFolderMounted(store, dir), { agentId: "a" });
  assert.equal(await agentFolderMounted(store, agentDirName("b")), undefined);
  await forgetAgentFolderMark(store.settings, "a");
  assert.equal(await agentFolderMounted(store, dir), undefined);
  map.set(`agent-folder:${dir}`, "?");
  assert.equal(await agentFolderMounted(store, dir), "unreadable");
});

test("files checked as read, 25", async () => {
  const env = setup({ rows: [["daytona"]] });
  const marks = env.marks();
  await marks.opened();
  let ran = 0;
  const ws = execMarked(heldFilesWorkspace({ exec: async () => (ran++, { code: 0 }) }, (text) => text), marks.exec);
  await ws.exec(["git"], { serverOwn: true });
  assert.deepEqual([ran, await env.mounted()], [1, false]);
  await ws.exec(["ls"], {});
  assert.equal(await env.mounted(), true);
});

test("files checked as read, 26", async () => {
  const HOUR = 3_600_000;
  for (const [after, want] of [[1, "before"], [HOUR - 1, "before"], [HOUR, true]]) {
    const env = setup({ rows: [["daytona"]], startedAt: 50 + after });
    await env.marks(2).opened();
    assert.equal(await env.mounted(), want);
  }
});
