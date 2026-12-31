// A run's file list (run-files.ts listFiles) over a Workspace whose every listing is a round trip, as a remote box's
// is: folders are listed several at a time, never more than LIST_AHEAD, and the answer is the one-folder-at-a-time
// walk's to the entry: the same files in the same order, the same cap, `deep` and `owned`, and a folder that cannot
// answer fails the list only when the walk reaches it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { packagesLast } from "./fixtures/packages-last.mjs";
import { LIST_AHEAD, listFiles, SHARED_AHEAD, WALK_DEPTH } from "../dist/run-files.js";
import { WorkspaceError, isWorkspaceError } from "../dist/workspace/workspace.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Workspace of `tree` ({ name: size | subtree }) answering only list, after `delayMs`, failing a folder `fails` names
 *  with its code. It counts its calls and the most it answered at once. */
function fakeWorkspace(tree, { delayMs = 0, fails = {} } = {}) {
  const seen = { calls: [], inFlight: 0, most: 0 };
  const at = (dir) => (dir === "" ? tree : dir.split("/").reduce((node, name) => node?.[name], tree));
  return {
    seen,
    async list(dir) {
      seen.calls.push(dir);
      seen.inFlight += 1;
      seen.most = Math.max(seen.most, seen.inFlight);
      try {
        if (delayMs) await sleep(delayMs);
        if (fails[dir]) throw new WorkspaceError(fails[dir], `${fails[dir]} at ${dir}`, { path: dir });
        const node = at(dir);
        if (node === undefined || typeof node === "number") throw new WorkspaceError("NOT_FOUND", "not there", { path: dir });
        return Object.entries(node).map(([name, value], i) => typeof value === "number"
          ? { name, kind: "file", size: value, mtimeMs: 1_700_000_000_000 + i }
          : { name, kind: "dir", size: 0, mtimeMs: 1_700_000_000_000 + i });
      } finally {
        seen.inFlight -= 1;
      }
    },
  };
}

/** The walk one folder at a time, as listFiles answered before it listed ahead: the answer every list must equal. */
async function walkedOneAtATime(workspace, cap, { owned: isOwned } = {}) {
  const files = [];
  const owned = [];
  let deep = false;
  const into = async (dir, level) => {
    let entries;
    try {
      entries = await workspace.list(dir);
    } catch (error) {
      if (isWorkspaceError(error) && ["NOT_FOUND", "ESCAPE", "REFUSED"].includes(error.code)) return true;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (dir === "" && isOwned?.(entry.name)) {
        owned.push(entry.name);
        continue;
      }
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.kind === "file") {
        files.push({ path, size_bytes: entry.size, modified_at: new Date(entry.mtimeMs).toISOString(), content_type: null });
        if (files.length > cap) return false;
      } else if (level + 1 > WALK_DEPTH) deep = true;
      else if (!(await into(path, level + 1))) return false;
    }
    return true;
  };
  await into("", 0);
  return { files: files.map((file) => file.path), deep, owned };
}

const outcome = async (walk) => {
  try {
    const { files, deep, owned } = await walk();
    return { files: files.map((file) => (typeof file === "string" ? file : file.path)), deep, owned };
  } catch (error) {
    return { threw: isWorkspaceError(error) ? error.code : String(error) };
  }
};

/** A tree of `dirs` folders, each with `filesEach` files: 20 at the root, the rest under them. */
function wideTree(dirs, filesEach) {
  const tree = {};
  const filesOf = (node) => { for (let f = 0; f < filesEach; f += 1) node[`f${f}.txt`] = f + 1; };
  const top = 20;
  for (let i = 0; i < top; i += 1) tree[`d${String(i).padStart(2, "0")}`] = {};
  let made = top;
  for (let i = 0; made < dirs; i = (i + 1) % top) {
    tree[`d${String(i).padStart(2, "0")}`][`s${made}`] = {};
    made += 1;
  }
  for (const top of Object.values(tree)) {
    filesOf(top);
    for (const sub of Object.values(top)) if (typeof sub === "object") filesOf(sub);
  }
  return tree;
}

/** A Workspace of `tree` whose listings are answered in rounds, every one asked so far at once, as a box answers round
 *  trips: `walk(workspace)` runs, and the rounds it took and the most listings in one round are counted. */
async function inRounds(tree, walk) {
  const pending = [];
  const seen = { rounds: 0, most: 0, calls: [] };
  const answer = fakeWorkspace(tree);
  const workspace = { list: (dir) => { seen.calls.push(dir); return new Promise((resolve, reject) => pending.push(() => answer.list(dir).then(resolve, reject))); } };
  let done = false;
  const walked = walk(workspace).finally(() => { done = true; });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    if (pending.length === 0) continue;
    seen.rounds += 1;
    seen.most = Math.max(seen.most, pending.length);
    for (const answerOne of pending.splice(0)) answerOne();
  }
  return { walked: await walked, seen };
}

test("200 folders are listed in a few rounds, never more than LIST_AHEAD at once, each once, the walk's answer to the file", async () => {
  const tree = wideTree(200, 3);
  const before = await inRounds(tree, (workspace) => walkedOneAtATime(workspace, 2000));
  const after = await inRounds(tree, (workspace) => listFiles(workspace, 2000));
  assert.equal(before.seen.rounds, 201, "one folder a round, one after another");
  // 201 folders, LIST_AHEAD a round, and the root and the first level before there are LIST_AHEAD to ask.
  assert.ok(after.seen.rounds <= Math.ceil(201 / LIST_AHEAD) + 4, `${after.seen.rounds} rounds`);
  assert.ok(after.seen.most <= LIST_AHEAD, `${after.seen.most} listings at once`);
  assert.equal(new Set(after.seen.calls).size, after.seen.calls.length, "each folder is listed once");
  assert.deepEqual(await outcome(async () => after.walked), await outcome(async () => before.walked));
});

/** A small seeded random number source, so a failing tree can be made again from its seed. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A random tree, with dot-names, a name the host owns, a chain deeper than WALK_DEPTH, and folders that are gone or
 *  cannot answer. */
function randomTree(random) {
  const fails = {};
  const grow = (path, level) => {
    const node = {};
    const count = Math.floor(random() * 6);
    for (let i = 0; i < count; i += 1) {
      const dot = random() < 0.1 ? "." : "";
      const name = `${dot}n${i}`;
      const here = path === "" ? name : `${path}/${name}`;
      if (level < 5 && random() < 0.45) {
        node[name] = grow(here, level + 1);
        const fate = random();
        if (fate < 0.05) fails[here] = "UNAVAILABLE";
        else if (fate < 0.1) fails[here] = "NOT_FOUND";
        else if (fate < 0.13) fails[here] = "REFUSED";
      } else node[name] = Math.floor(random() * 1000);
    }
    return node;
  };
  const tree = grow("", 0);
  tree.learning = { "kept.md": 1 };
  let chain = tree;
  for (let level = 0; level < WALK_DEPTH + 2; level += 1) chain = chain[`deep${level}`] = { [`f${level}`]: level };
  return { tree, fails };
}

test("over random trees, at caps from none to past every file, listFiles answers what the one-at-a-time walk does", async () => {
  const owned = (name) => name === "learning";
  for (let seed = 1; seed <= 150; seed += 1) {
    const { tree, fails } = randomTree(seeded(seed));
    for (const cap of [0, 1, 3, 7, 20, 60, 2000]) {
      const want = await outcome(() => walkedOneAtATime(fakeWorkspace(tree, { fails }), cap, { owned }));
      const got = await outcome(() => listFiles(fakeWorkspace(tree, { fails, delayMs: seed % 3 }), cap, { owned }));
      assert.deepEqual(got, want, `seed ${seed}, cap ${cap}`);
    }
  }
});

test("a folder that cannot answer, past where the cap stops the walk, does not fail the list; one before it does", async () => {
  const tree = { a: { "1.txt": 1, "2.txt": 2, "3.txt": 3 }, b: { "4.txt": 4 } };
  const fails = { b: "UNAVAILABLE" };
  const capped = await listFiles(fakeWorkspace(tree, { fails, delayMs: 5 }), 2);
  assert.deepEqual(capped.files.map((file) => file.path), ["a/1.txt", "a/2.txt", "a/3.txt"]);
  await assert.rejects(listFiles(fakeWorkspace(tree, { fails, delayMs: 5 }), 2000), (error) => isWorkspaceError(error, "UNAVAILABLE"));
});

test("a dot-name, a name the host owns and a folder past WALK_DEPTH are never listed", async () => {
  const { tree } = randomTree(seeded(7));
  tree[".git"] = { objects: { "x": 1 } };
  const workspace = fakeWorkspace(tree, { delayMs: 1 });
  const listed = await listFiles(workspace, 2000, { owned: (name) => name === "learning" });
  assert.deepEqual(listed.owned, ["learning"]);
  assert.equal(listed.deep, true);
  for (const dir of workspace.seen.calls) {
    assert.ok(!dir.split("/").some((part) => part.startsWith(".")), `listed ${dir}`);
    assert.ok(!dir.startsWith("learning"), `listed ${dir}`);
    assert.ok(dir === "" || dir.split("/").length <= WALK_DEPTH, `listed ${dir}`);
  }
});

test("an owned callback that throws fails the list, as the walk's own call did, and leaves no rejection unhandled", async () => {
  const unhandled = [];
  const seeUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", seeUnhandled);
  try {
    const tree = { a: { "1.txt": 1 }, b: { "2.txt": 2 } };
    await assert.rejects(listFiles(fakeWorkspace(tree, { delayMs: 2 }), 2000, { owned: () => { throw new Error("owned threw"); } }), /owned threw/);
    await sleep(50);
  } finally {
    process.off("unhandledRejection", seeUnhandled);
  }
  assert.deepEqual(unhandled.map(String), []);
});

/** A Workspace of `tree` whose listing of any folder `hangs` names does not answer until `release()`, as a box that
 *  stopped answering for a while: `hung` holds those not yet answered. */
function hangingWorkspace(tree, hangs) {
  const answer = fakeWorkspace(tree);
  const hung = [];
  return {
    hung,
    release: () => { for (const answerOne of hung.splice(0)) answerOne(); },
    list: (dir) => (hangs(dir) ? new Promise((resolve, reject) => hung.push(() => answer.list(dir).then(resolve, reject))) : answer.list(dir)),
  };
}

/** A tree whose first folder holds three files and whose 12 others each hold one folder, and the folders a walk capped
 *  at two files never reads. */
const cappedTree = () => {
  const tree = { a: { "1.txt": 1, "2.txt": 2, "3.txt": 3 } };
  for (let i = 0; i < 12; i += 1) tree[`b${String(i).padStart(2, "0")}`] = { inner: { "x.txt": 1 } };
  return { tree, unread: (dir) => dir.startsWith("b") };
};

test("a capped list answers without waiting on a listing it asked ahead and never reads, one that never answers included", { timeout: 10_000 }, async () => {
  const { tree, unread } = cappedTree();
  const answered = await Promise.race([
    listFiles(hangingWorkspace(tree, unread), 2).then((listed) => listed.files.map((file) => file.path)),
    sleep(2000).then(() => "still waiting"),
  ]);
  assert.deepEqual(answered, ["a/1.txt", "a/2.txt", "a/3.txt"]);
});

test("listings asked ahead hold their share of SHARED_AHEAD until they answer: meanwhile a list asks only for the folder it is at, never waiting for a share, and answers", { timeout: 10_000 }, async () => {
  const { tree, unread } = cappedTree();
  const workspace = hangingWorkspace(tree, unread);
  try {
    for (let i = 0; i < 6; i += 1) assert.deepEqual((await listFiles(workspace, 2)).files.map((file) => file.path), ["a/1.txt", "a/2.txt", "a/3.txt"]);
    assert.ok(workspace.hung.length <= SHARED_AHEAD, `${workspace.hung.length} listings asked ahead and still running`);
    const meanwhile = await inRounds(wideTree(200, 3), (fresh) => listFiles(fresh, 2000));
    assert.equal(meanwhile.seen.most, 1, "no share left to ask ahead with: one folder at a time");
    assert.deepEqual(await outcome(async () => meanwhile.walked), await outcome(() => walkedOneAtATime(fakeWorkspace(wideTree(200, 3)), 2000)));
  } finally {
    workspace.release();
    await sleep(20);
  }
  const after = await inRounds(wideTree(200, 3), (fresh) => listFiles(fresh, 2000));
  assert.ok(after.seen.rounds <= Math.ceil(201 / LIST_AHEAD) + 4, `${after.seen.rounds} rounds once they answered`);
});

test("lists at once ask ahead within SHARED_AHEAD together: past it each lists only the folder it is at, and each answers the walk's answer", async () => {
  const tree = wideTree(200, 3);
  const workspace = fakeWorkspace(tree, { delayMs: 5 });
  const lists = 12;
  const answers = await Promise.all(Array.from({ length: lists }, () => outcome(() => listFiles(workspace, 2000))));
  assert.ok(workspace.seen.most <= SHARED_AHEAD + lists, `${workspace.seen.most} listings at once`);
  assert.ok(workspace.seen.most < lists * LIST_AHEAD, `${workspace.seen.most} listings at once: the shared bound held them`);
  const want = await outcome(() => walkedOneAtATime(fakeWorkspace(tree), 2000));
  for (const answer of answers) assert.deepEqual(answer, want);
});

test("a capped walk over a deep, wide tree asks ahead the folders it reaches next: few rounds, and few listings past where it stopped", async () => {
  const tree = {};
  for (let i = 0; i < 300; i += 1) {
    const top = tree[`d${String(i).padStart(3, "0")}`] = {};
    for (let j = 0; j < 10; j += 1) top[`s${j}`] = { "a.txt": 1, "b.txt": 2 };
  }
  const cap = 200;
  const before = await inRounds(tree, (workspace) => walkedOneAtATime(workspace, cap));
  const after = await inRounds(tree, (workspace) => listFiles(workspace, cap));
  assert.deepEqual(await outcome(async () => after.walked), await outcome(async () => before.walked));
  const read = new Set(before.seen.calls);
  const past = after.seen.calls.filter((dir) => !read.has(dir));
  assert.ok(after.seen.rounds <= Math.ceil(read.size / LIST_AHEAD) + 4, `${after.seen.rounds} rounds for ${read.size} folders read`);
  assert.ok(past.length <= 3 * LIST_AHEAD, `${past.length} listings past where the walk stopped`);
});

packagesLast((paths, fail) => {
  const tree = {};
  for (const path of paths) {
    const parts = path.split("/");
    const file = parts.pop();
    const dir = parts.reduce((node, name) => node[name] ??= {}, tree);
    dir[file] = 1;
  }
  const workspace = fakeWorkspace(tree, { fails: fail ? { node_modules: "UNAVAILABLE" } : {} });
  return { workspace, calls: () => workspace.seen.calls };
});
