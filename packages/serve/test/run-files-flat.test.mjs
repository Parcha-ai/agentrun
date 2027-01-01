// A run's file list (run-files.ts listFiles) over a disk that lists a whole folder flat (Workspace.listDeep: Archil's
// recursive listing): a few pages, not a listing a folder, and the walk's answer. A whole folder answers the walk's
// files, `deep` and `owned`; one past the cap, the first files in the disk's key order. A dot-name, a host-owned name at
// the root and a folder past WALK_DEPTH are passed by as the walk passes them, and a big one is not read to its end. On a
// disk that ignores start-after, where reading it through would cost more, the folders are listed one at a time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { packagesLast } from "./fixtures/packages-last.mjs";
import { listFiles, WALK_DEPTH } from "../dist/run-files.js";
import { listRunFiles, readRunFile } from "../dist/run-reads-over-store.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { readOnlyWorkspace } from "../dist/workspace/server-run-workspace.js";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";

const ROOT = "agents/a/runs/r/work";

/** A fake disk holding `paths` (a path ending in "/" an empty folder) under ROOT, each file `size` bytes, listing
 *  `pageSize` keys a page. */
function diskOf(paths, { pageSize = 1000 } = {}) {
  const disk = new FakeArchilDisk();
  disk.pageSize = pageSize;
  for (const path of paths) {
    const parts = `${ROOT}/${path}`.replace(/\/$/, "").split("/");
    const folders = path.endsWith("/") ? parts.length : parts.length - 1;
    for (let i = 1; i <= folders; i += 1) disk.dirs.add(parts.slice(0, i).join("/"));
    if (!path.endsWith("/")) disk.files.set(`${ROOT}/${path}`, new Uint8Array(path.length % 7));
  }
  return disk;
}

const listings = (disk) => disk.calls.filter((call) => call.op === "listPage");

test("individual run reads ask Archil for the full key, even for a cut, HEAD or a miss", async () => {
  const path = "images/item.txt";
  const key = `${ROOT}/${path}`;
  const disk = diskOf([path, path + ".bak", "images/item.png", "images/other.txt"], { pageSize: 1 });
  disk.files.set(key, Buffer.from("hello"));
  const workspace = readOnlyWorkspace(archilWorkspace(disk, ROOT));
  const deps = {
    withheld: async () => false, runWorkspace: async () => workspace,
    cutValues: async () => ({ values: [] }), cut: async (text) => text.toUpperCase(),
  };
  async function read(name, method, query = "") {
    const chunks = [];
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      write(chunk) { chunks.push(chunk); return true; },
      end(chunk) { if (chunk) chunks.push(chunk); },
    };
    await readRunFile({}, "r", name, { method, headers: { range: "bytes=1-3" } }, res, new URL("http://x/" + query), deps);
    return [res.status, res.headers["content-length"], Buffer.concat(chunks).toString()];
  }
  assert.deepEqual(await read(path, "HEAD"), [206, 3, ""]);
  assert.equal(disk.calls.some((call) => call.op === "getRange"), false);
  assert.deepEqual(await read(path, "GET"), [206, 3, "ell"]);
  disk.files.set(key, Buffer.from("edited"));
  assert.deepEqual(await read(path, "GET", "?cut=run"), [200, 6, "EDITED"]);
  assert.deepEqual(listings(disk).map((call) => call.prefix), [key, key, key]);
  for (const name of ["images/item", "images"]) {
    const before = listings(disk).length;
    await assert.rejects(read(name, "GET"), { code: "not_found" });
    assert.ok(listings(disk).slice(before).every((call) => call.prefix === `${ROOT}/${name}`));
  }
});

test("a link a command made in the run's folder is 404 when it is read, cut or not; a disk that can't answer is no 404", async () => {
  const disk = diskOf(["out/real.txt"]);
  disk.links.set(`${ROOT}/out/link.txt`, "real.txt");
  const deps = { withheld: async () => false, runWorkspace: async () => readOnlyWorkspace(archilWorkspace(disk, ROOT)), cutValues: async () => ({ values: [] }), cut: async (text) => text };
  const read = (query = "") => readRunFile({}, "r", "out/link.txt", { method: "GET", headers: {} }, { writeHead: () => assert.fail("a head was sent") }, new URL("http://x/" + query), deps);
  for (const query of ["", "?cut=run"]) await assert.rejects(read(query), (error) => error.code === "not_found" && error.status === 404, query);
  disk.links.clear();
  disk.files.set(`${ROOT}/out/link.txt`, Buffer.from("text"));
  disk.getRange = async () => { throw new FakeDiskError(500, "InternalError", "the disk is not well"); };
  for (const query of ["", "?cut=run"]) await assert.rejects(read(query), (error) => error.code === "UNAVAILABLE", query);
});

/** The workspace as the walk reads it: its listings one folder at a time, no flat listing. */
const walked = (workspace) => ({ list: (dir) => workspace.list(dir) });
const bytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const pathsOf = ({ files, deep, owned }) => ({ files: files.map((file) => file.path), deep, owned });

/** A checked-out repository: a .git, sources, and a node_modules of `packages` packages, each 7 files in 3 folders. */
function repository(packages) {
  const paths = ["notes.md"];
  for (let i = 0; i < 60; i += 1) paths.push(`app/.git/objects/o${i}`);
  for (let d = 0; d < 40; d += 1) for (let f = 0; f < 6; f += 1) paths.push(`app/src/m${d}/f${f}.tsx`);
  for (let p = 0; p < packages; p += 1) {
    for (const file of ["package.json", "README.md", "index.js", "lib/a.js", "lib/b.js", "dist/c.js", "dist/d.js"]) paths.push(`app/node_modules/pkg${p}/${file}`);
  }
  return paths;
}

test("a repository's 2,000 files are listed in a few pages of the disk's listing, not one listing a folder", async () => {
  const disk = diskOf(repository(700));
  const { files, deep } = await listFiles(archilWorkspace(disk, ROOT), 2000);
  assert.equal(files.length, 2001, "past the cap, as the walk stops");
  assert.equal(deep, false);
  assert.ok(files.every((file) => !file.path.includes("/.")), "nothing under .git");
  // 2,000 files and their folders' keys at 1,000 keys a page: three pages. The walk asked one a folder: 872.
  assert.ok(listings(disk).length <= 4, `${listings(disk).length} listings`);
  assert.ok(listings(disk).every((call) => call.recursive), "every listing is the flat one");
});

test("the server's read-only view of a run's folder lists it flat too", async () => {
  const disk = diskOf(repository(700));
  const view = readOnlyWorkspace(archilWorkspace(disk, ROOT));
  assert.equal(typeof view.listDeep, "function");
  const { files } = await listFiles(view, 2000);
  assert.equal(files.length, 2001);
  assert.ok(listings(disk).length <= 4, `${listings(disk).length} listings`);
});

test("a whole folder lists the files, sizes and times the walk does, with the same deep and owned", async () => {
  const deepChain = Array.from({ length: WALK_DEPTH + 2 }, (_, i) => `d${i}`);
  const paths = [
    ...repository(30),
    ".env", ".cache/x/y.bin", "a/.hidden/z.txt", "a/.dotfile", "a/b.txt", "a-b/c.txt", "a.txt", "learning/kept.md", "learning.md",
    `${deepChain.slice(0, WALK_DEPTH).join("/")}/at-depth.txt`, `${deepChain.join("/")}/too-deep.txt`, `${deepChain.slice(0, WALK_DEPTH).join("/")}/.x/y.txt`,
    "empty/", "spaces in name/file one.txt", "ünïcode/ﬁle.txt", "emoji/😀.txt",
  ];
  const owned = (name) => name === "learning";
  for (const pageSize of [1, 3, 1000]) {
    const disk = diskOf(paths, { pageSize });
    const flat = pathsOf(await listFiles(archilWorkspace(disk, ROOT), 2000, { owned }));
    const walk = pathsOf(await listFiles(walked(archilWorkspace(disk, ROOT)), 2000, { owned }));
    assert.deepEqual(flat.files.toSorted(), walk.files.toSorted(), `page ${pageSize}`);
    assert.equal(flat.deep, true);
    assert.equal(walk.deep, true);
    assert.deepEqual(flat.owned, walk.owned);
    const full = await listFiles(archilWorkspace(disk, ROOT), 2000, { owned });
    const each = await listFiles(walked(archilWorkspace(disk, ROOT)), 2000, { owned });
    assert.deepEqual(full.files.toSorted((a, b) => bytes(a.path, b.path)), each.files.toSorted((a, b) => bytes(a.path, b.path)), "sizes, times and types too");
  }
});

/** A small seeded random number source, so a failing tree can be made again from its seed. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Random paths with dot-names, names with "-" and "." beside folders of the same stem, a host-owned name and a chain
 *  past WALK_DEPTH. */
function randomPaths(random) {
  const names = ["a", "a-b", "a.b", ".a", "b", "B", "c0", "c", "learning", "z"];
  const paths = new Set();
  const count = 1 + Math.floor(random() * 60);
  for (let i = 0; i < count; i += 1) {
    const depth = Math.floor(random() * 5);
    const parts = Array.from({ length: depth }, () => names[Math.floor(random() * names.length)]);
    paths.add([...parts, `f${Math.floor(random() * 4)}${random() < 0.1 ? ".x" : ""}`].join("/"));
  }
  if (random() < 0.3) paths.add(`${Array.from({ length: WALK_DEPTH + 1 }, (_, i) => `n${i}`).join("/")}/deep.txt`);
  // A file where a folder of the same name is kept is not a disk's; keep only paths no other path runs through.
  const all = [...paths];
  return all.filter((path) => !all.some((other) => other.startsWith(`${path}/`)));
}

test("over random folders, a whole one lists the walk's files, and one past the cap the first in the disk's key order", async () => {
  const owned = (name) => name === "learning";
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = seeded(seed);
    const paths = randomPaths(random);
    const pageSize = 1 + Math.floor(random() * 5);
    const disk = diskOf(paths, { pageSize });
    disk.ignoresStartAfter = random() < 0.3;
    const walk = pathsOf(await listFiles(walked(archilWorkspace(disk, ROOT)), 10_000, { owned }));
    const whole = walk.files.toSorted(bytes);
    for (const cap of [0, 1, 3, 10, 10_000]) {
      const flat = pathsOf(await listFiles(archilWorkspace(disk, ROOT), cap, { owned }));
      assert.deepEqual(flat.files, whole.slice(0, cap + 1), `seed ${seed}, cap ${cap}`);
      if (cap === 10_000) {
        assert.equal(flat.deep, walk.deep, `seed ${seed}: deep`);
        assert.deepEqual(flat.owned, walk.owned, `seed ${seed}: owned`);
      }
    }
  }
});

test("a big folder left out (a .venv) is passed by: the next listing starts past it, not read to its end", async () => {
  const paths = ["a.txt", "z.txt"];
  for (let i = 0; i < 5000; i += 1) paths.push(`.venv/lib/site-packages/p${i}/m.py`);
  for (let i = 0; i < 3000; i += 1) paths.push(`src/.cache/c${i}`);
  paths.push("src/main.py");
  const disk = diskOf(paths, { pageSize: 100 });
  const { files } = await listFiles(archilWorkspace(disk, ROOT), 2000);
  assert.deepEqual(files.map((file) => file.path).toSorted(), ["a.txt", "src/main.py", "z.txt"]);
  // One page into .venv, one past it into src/.cache, one past that: never the 80 pages the two hold.
  assert.ok(listings(disk).length <= 4, `${listings(disk).length} listings`);
  assert.ok(listings(disk).some((call) => call.startAfter?.startsWith(`${ROOT}/.venv/`)), "a listing started past .venv");
});

test("a folder passed by whose names start past the start-after character still ends the list, every file after it listed", { timeout: 10_000 }, async () => {
  // A listing started past ".venv/" + U+10FFFF still answers ".venv/" + U+10FFFF + more: three pages of them here. The
  // list reads them through rather than starting the same listing again.
  const paths = ["a.txt"];
  for (let i = 0; i < 250; i += 1) paths.push(`.venv/\u{10FFFF}${String(i).padStart(3, "0")}`);
  for (let i = 0; i < 200; i += 1) paths.push(`.venv/p${i}.py`);
  paths.push("z/main.py");
  const disk = diskOf(paths, { pageSize: 100 });
  const { files } = await listFiles(archilWorkspace(disk, ROOT), 2000);
  assert.deepEqual(files.map((file) => file.path).toSorted(), ["a.txt", "z/main.py"]);
  assert.ok(listings(disk).length <= 8, `${listings(disk).length} listings`);
  assert.equal(listings(disk).filter((call) => call.startAfter !== undefined).length, 1, "one listing started past .venv");
});

test("on a disk that ignores start-after, the list is the same and no listing is read through more than twice", async () => {
  const paths = ["a.txt", "z.txt"];
  for (let i = 0; i < 500; i += 1) paths.push(`.venv/p${i}.py`);
  for (let i = 0; i < 300; i += 1) paths.push(`src/.cache/c${i}`);
  paths.push("src/main.py");
  const disk = diskOf(paths, { pageSize: 100 });
  disk.ignoresStartAfter = true;
  const { files } = await listFiles(archilWorkspace(disk, ROOT), 2000);
  assert.deepEqual(files.map((file) => file.path).toSorted(), ["a.txt", "src/main.py", "z.txt"]);
  // 805 keys and folders at 100 a page: 9 pages read through, once more from the start after the one try past .venv.
  assert.ok(listings(disk).length <= 2 * 10, `${listings(disk).length} listings`);
});

test("a folder not there lists nothing, and a disk that fails fails the list as the walk's does", async () => {
  const disk = diskOf(["x.txt"]);
  assert.deepEqual((await listFiles(archilWorkspace(disk, `${ROOT}-none`), 2000)).files, []);
  disk.gone = { region: "aws-us-east-1", words: "disk not found" };
  const failure = (workspace) => listFiles(workspace, 2000).then(() => undefined, (error) => ({ code: error.code, message: error.message }));
  const flat = await failure(archilWorkspace(disk, ROOT));
  assert.equal(flat?.code, "UNAVAILABLE");
  assert.deepEqual(flat, await failure(walked(archilWorkspace(disk, ROOT))));
});

/** The first pages of a folder of a disk that ignores start-after, and what they cost: `diskOf` with that. */
function ignoring(paths, options) {
  const disk = diskOf(paths, options);
  disk.ignoresStartAfter = true;
  return disk;
}
const many = (count, path) => Array.from({ length: count }, (_, i) => path(String(i).padStart(5, "0")));
const listed = async (disk, cap = 2000) => pathsOf(await listFiles(archilWorkspace(disk, ROOT), cap));
const shallow = (disk) => listings(disk).filter((call) => !call.recursive);

test("on a disk that ignores start-after, a big folder passed by is not read through: the folders are listed instead", async () => {
  const paths = [...many(80_000, (i) => `node_modules/.pnpm/p/f${i}`), ...many(200, (i) => `node_modules/pkg${i}`), ...many(2500, (i) => `src/f${i}`)];
  const honouring = diskOf(paths);
  const expected = await listed(honouring);
  assert.equal(expected.files.length, 2001);
  // Three listings of the whole folder, as before: one into .pnpm, one past it, its next page.
  assert.equal(listings(honouring).length, 4);
  assert.equal(shallow(honouring).length, 0);
  const disk = ignoring(paths);
  assert.deepEqual(await listed(disk), expected);
  assert.ok(listings(disk).length <= 10, `${listings(disk).length} listings`);
  assert.ok(shallow(disk).every((call) => !call.prefix.includes(".pnpm")), "nothing listed in the folder passed by");
});

test("many small folders are still listed flat, a few pages, on either disk", async () => {
  const paths = many(3000, (i) => `d${i}/f`);
  for (const disk of [diskOf(paths), ignoring(paths)]) {
    assert.equal((await listed(disk)).files.length, 2001);
    assert.equal(listings(disk).length, 5);
    assert.equal(shallow(disk).length, 0);
  }
});

test("folders that would cost more to list than the pages left to read are read through", async () => {
  const paths = [...many(5000, (i) => `.git/o${i}`), ...many(3000, (i) => `d${i}/f`)];
  const disk = ignoring(paths);
  assert.equal((await listed(disk)).files.length, 2001);
  // The whole listing's pages, the one try past .git, and the root's own three pages, which count its folders.
  assert.ok(listings(disk).length <= 15, `${listings(disk).length} listings`);
  assert.ok(listings(disk).every((call) => !call.prefix.startsWith(`${ROOT}/d`)), "no folder listed on its own");
});

test("listed folder by folder, the list is the flat one name by name: nested folders, a dot file beside a dot folder, an empty folder, a cut inside a folder", async () => {
  const paths = [
    "a/.cache.txt", ...many(40, (i) => `a/.cache/k${i}`), "a/b/c/one.txt", "a/b/two.txt", "a/d/three.txt", "a/z.txt",
    "a-b.txt", "empty/", "m/x.txt", "m-/n.txt", "z/1.txt", "z/2.txt", "z/3.txt",
  ];
  const all = ["a-b.txt", "a/b/c/one.txt", "a/b/two.txt", "a/d/three.txt", "a/z.txt", "m-/n.txt", "m/x.txt", "z/1.txt", "z/2.txt", "z/3.txt"];
  for (let cap = 0; cap <= all.length; cap += 1) {
    for (const disk of [diskOf(paths, { pageSize: 4 }), ignoring(paths, { pageSize: 4 })]) {
      const found = await listed(disk, cap);
      assert.deepEqual(found, { files: all.slice(0, cap + 1), deep: false, owned: [] }, `cap ${cap}`);
      assert.equal(shallow(disk).length > 0, disk.ignoresStartAfter && cap > 0, `cap ${cap}: listed folder by folder`);
    }
  }
});

test("a folder that sorts before the one passed by only by its name is no sign the disk ignores start-after", async () => {
  // "m/" sorts after "m-/.d/", while the name "m" sorts before it.
  const disk = diskOf([...many(6, (i) => `m-/.d/k${i}`), "m/", ...many(20, (i) => `m/.e/k${i}`), "z.txt"], { pageSize: 4 });
  assert.deepEqual((await listed(disk)).files, ["z.txt"]);
  assert.equal(shallow(disk).length, 0);
  assert.equal(listings(disk).filter((call) => call.startAfter !== undefined).length, 2);
});

test("a shallow listing that fails fails the list", async () => {
  const disk = ignoring([...many(40, (i) => `.cache/k${i}`), "src/a.txt"], { pageSize: 4 });
  const real = disk.listPage.bind(disk);
  disk.listPage = async (prefix, options) => {
    if (!options.recursive) throw new FakeDiskError(500, "InternalError", "the disk is not well");
    return real(prefix, options);
  };
  await assert.rejects(listFiles(archilWorkspace(disk, ROOT), 2000), (error) => error.code === "UNAVAILABLE");
});

test("a list of a run's files logs what it cost: its pages and time, no path", async () => {
  const disk = diskOf(["out/real.txt"]);
  const lines = [];
  const deps = { withheld: async () => false, runWorkspace: async () => readOnlyWorkspace(archilWorkspace(disk, ROOT)), gone: async () => false, log: (line) => lines.push(line) };
  const { files } = await listRunFiles({ runs: { get: async () => ({}) }, settings: { get: async () => undefined } }, "r1", deps);
  assert.equal(files.length, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^at=\S+ event=run_files_list run=r1 pages=1 ms=\d+$/);
});

packagesLast((paths, fail) => {
  const disk = diskOf(paths);
  if (fail) {
    const list = disk.listPage.bind(disk);
    disk.listPage = async (prefix, options) => {
      if (prefix === `${ROOT}/node_modules/`) throw new FakeDiskError(500, "InternalError", "unavailable");
      return list(prefix, options);
    };
  }
  return { workspace: archilWorkspace(disk, ROOT), calls: () => listings(disk).map(({ prefix }) => prefix.slice(ROOT.length + 1, -1)) };
});

test("a flat list starts past packages and visits them in turn with either cursor behavior", async () => {
  for (const ignores of [false, true]) {
    const disk = diskOf([...many(40, (i) => `a/node_modules/p${i}`), "b/out"], { pageSize: 4 });
    disk.ignoresStartAfter = ignores;
    const { files } = await listFiles(archilWorkspace(disk, ROOT), 2);
    assert.deepEqual(files.map((file) => file.path), ["b/out", "a/node_modules/p00000", "a/node_modules/p00001"]);
    assert.ok(listings(disk).some((call) => call.startAfter?.startsWith(`${ROOT}/a/node_modules/`)));
  }
});
