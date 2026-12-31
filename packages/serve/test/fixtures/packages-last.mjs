import assert from "node:assert/strict";
import { test } from "node:test";
import { listRunFiles } from "../../dist/run-reads-over-store.js";
import { listFiles } from "../../dist/run-files.js";

export function packagesLast(open) {
  const many = (dir) => Array.from({ length: 2100 }, (_, i) => `${dir}/f${i}`);
  const response = (workspace) => listRunFiles({ settings: { get: async () => undefined } }, "r1", {
    withheld: async () => false, runWorkspace: async () => workspace, gone: async () => false,
  });

  for (const name of ["node_modules", "site-packages"]) {
    test(`b/out comes first with 2,100 files in a/${name}`, async () => {
      const { workspace } = open([...many(`a/${name}`), "b/out"]);
      const { files, truncated } = await response(workspace);
      assert.equal(files.length, 2000);
      assert.equal(truncated, true);
      assert.equal(files[0].path, "b/out");
      assert.ok(files.slice(1).every((file) => file.path.startsWith(`a/${name}/`)));
    });
  }

  test("a complete list names installed packages last", async () => {
    const paths = ["a/node_modules/p", "a/node_modules/site-packages/q", "b/out"];
    const { workspace } = open(paths);
    const { files, truncated } = await response(workspace);
    assert.deepEqual(files.map((file) => file.path), ["b/out", ...paths.slice(0, 2)]);
    assert.equal(truncated, false);
  });

  test("top-level and three-level package folders follow ordinary files", async () => {
    const { workspace } = open(["a/b/c/site-packages/p", "node_modules/q", "z"]);
    const { files } = await listFiles(workspace, 3);
    assert.deepEqual(files.map((file) => file.path), ["z", "a/b/c/site-packages/p", "node_modules/q"]);
  });

  test("an overflowing ordinary list stops before listing packages", async () => {
    const { workspace, calls } = open([...many("node_modules"), ...many("z")]);
    const { files, truncated } = await response(workspace);
    assert.equal(files.length, 2000);
    assert.equal(truncated, true);
    assert.ok(files.every((file) => file.path.startsWith("z/")));
    assert.ok(!calls().includes("node_modules"));
  });

  test("a package listing failure counts only at its turn", async () => {
    const { workspace } = open(["node_modules/p", "z/a", "z/b"], true);
    assert.equal((await listFiles(workspace, 1)).files.length, 2);
    await assert.rejects(listFiles(workspace, 2), { code: "UNAVAILABLE" });
  });

  test("a file named node_modules keeps its ordinary place", async () => {
    const { workspace } = open(["node_modules", "z"]);
    assert.deepEqual((await listFiles(workspace, 2)).files.map((file) => file.path), ["node_modules", "z"]);
  });

  test("one package file beyond 2,000 ordinary files marks the list truncated", async () => {
    const { workspace } = open(["node_modules/p", ...many("z").slice(0, 2000)]);
    const { files, truncated } = await response(workspace);
    assert.equal(files.length, 2000);
    assert.ok(files.every((file) => file.path.startsWith("z/")));
    assert.equal(truncated, true);
  });
}
