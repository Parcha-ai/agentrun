// A run's file list (run-files.ts listFiles) over a Workspace whose every listing is a round trip, as a remote box's
// is: folders are listed several at a time, never more than LIST_AHEAD, and the answer is the one-folder-at-a-time
// walk's to the entry: the same files in the same order, the same cap, `deep` and `owned`, and a folder that cannot
// answer fails the list only when the walk reaches it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIST_AHEAD, listFiles, WALK_DEPTH } from "../dist/run-files.js";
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

test("200 folders at 50 ms a listing are listed in under 2 s, never more than LIST_AHEAD at once, the walk's answer to the file", async () => {
  const tree = wideTree(200, 3);
  const workspace = fakeWorkspace(tree, { delayMs: 50 });
  const started = performance.now();
  const listed = await listFiles(workspace, 2000);
  const took = performance.now() - started;
  assert.ok(took < 2000, `took ${Math.round(took)} ms over ${workspace.seen.calls.length} listings`);
  assert.ok(workspace.seen.most <= LIST_AHEAD, `${workspace.seen.most} listings at once`);
  assert.equal(new Set(workspace.seen.calls).size, workspace.seen.calls.length, "each folder is listed once");
  assert.deepEqual(await outcome(async () => listed), await outcome(() => walkedOneAtATime(fakeWorkspace(tree), 2000)));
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
