import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileRoutes } from "../dist/routes/files.js";
import { workspaceRoutes } from "../dist/routes/workspace.js";
import { agentHomeFolder } from "../dist/workspace/paths.js";

const stamp = "2026-07-01T00:00:00.000Z";
const file = (name) => ({ name, kind: "file", size: 1, mtimeMs: Date.parse(stamp) });
const view = (path) => ({ path, size_bytes: 1, modified_at: stamp, content_type: "text/plain; charset=utf-8" });
const names = Array.from({ length: 2000 }, (_, i) => "z" + String(i).padStart(4, "0") + ".txt");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Compare the actual JSON bytes, including the order of the keys, without printing thousands of rows on failure.
async function checkReply(answer, expected) {
  const res = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(bytes) { this.bytes = bytes; },
  };
  await answer(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["content-type"], "application/json");
  const body = JSON.parse(res.bytes);
  assert.equal(body.files.length, expected.files.length);
  assert.equal(body.truncated, expected.truncated);
  assert.equal(body.complete, true);
  assert.equal(hash(res.bytes), hash(JSON.stringify(expected)));
}

async function runList(workspace, expected, truncated, cut = false) {
  const trace = [];
  const routes = fileRoutes({
    needRun: async () => trace.push("run"),
    store: { settings: { get: async () => { trace.push("mark"); return undefined; } } },
    runReadsDeps: {
      withheld: async () => { trace.push("withheld"); return false; },
      runFacts: async () => { trace.push("facts"); return undefined; },
      gone: async () => { trace.push("gone"); },
      runWorkspace: async () => { trace.push("workspace"); return workspace; },
      cutValues: async () => { trace.push("cut"); return { values: ["sample-value"] }; },
    },
  });
  const url = new URL(cut ? "http://localhost/?cut=run" : "http://localhost/");
  await checkReply((res) => routes.listRunFiles(res, url, "report"),
    { run_id: "report", files: expected, complete: true, truncated });
  assert.deepEqual(trace, ["run", "withheld", "mark", "gone", "workspace", "mark", ...(cut ? ["cut", "cut"] : [])]);
}

test("a run with no folder or exactly 2,000 files has a complete, untruncated list", async () => {
  await runList(null, [], false);
  await runList({ list: async () => names.map(file) }, names.map(view), false);
});

test("a run sorts the first 2,001 files before selecting and naming the 2,000 it returns", async () => {
  // The first extra row sorts to the front. The next would also fit near the front, but the walk has stopped.
  const extra = "a-sample-value.txt";
  const workspace = { list: async () => [...names.toReversed(), extra, "b-unseen.txt"].map(file) };
  const selected = [extra, ...names.slice(0, 1999)].map(view);
  await runList(workspace, selected, true);
  const named = selected.map((row) => ({ ...row, name: row.path === extra ? "a-[redacted].txt" : row.path }));
  await runList(workspace, named, true, true);
});

const deep = {
  async list(dir) {
    assert.ok(dir.split("/").length <= 16, "the walk entered a folder below the depth limit");
    return [...(dir ? [] : [file("top.txt")]), { name: "next", kind: "dir" }];
  },
};

test("a run that reaches the depth limit reports truncation even with a single file", async () => {
  await runList(deep, [view("top.txt")], true);
});

test("a host-owned home folder counts as one sorted entry and hides its contents", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "file-list-"));
  t.after(() => rm(data, { force: true, recursive: true }));
  const home = agentHomeFolder(data, "keeper");
  await mkdir(join(home, "learning"), { recursive: true });
  await writeFile(join(home, "learning", "private.txt"), "hidden");
  for (let i = 0; i < names.length; i += 32) {
    await Promise.all(names.slice(i, i + 32).map(async (name) => {
      const path = join(home, name);
      await writeFile(path, "x");
      await utimes(path, new Date(stamp), new Date(stamp));
    }));
  }
  const routes = fileRoutes({ data, needAgent: async () => {} });
  const files = [{ path: "learning", host_owned: true }, ...names.slice(0, 1999).map(view)];
  await checkReply((res) => routes.listHomeFiles(res, "keeper"),
    { agent_id: "keeper", files, complete: true, truncated: true });
});

async function diskList(desk, agents, files, truncated) {
  const roots = [];
  const archil = {
    async workspaceDiskFiles(_workspace) {
      return (root) => {
        roots.push(root);
        return root === "desk" ? desk : agents;
      };
    },
  };
  const routes = workspaceRoutes({ archil });
  await checkReply((res) => routes.listFilesOnDisk(res, new URL("http://localhost/")),
    { files, complete: true, truncated });
  assert.deepEqual(roots, ["desk", "agents"]);
}

test("the disk lists desk first, sorts each root and applies the limit to both together", async () => {
  const desk = { list: async () => [file("z.txt"), file("a.txt")] };
  const agents = { list: async () => names.slice(0, 1999).reverse().map(file) };
  await diskList(desk, agents, [view("desk/a.txt"), view("desk/z.txt"),
    ...names.slice(0, 1998).map((name) => view("agents/" + name))], true);
});

test("the disk remembers depth overflow in either root", async () => {
  const empty = { list: async () => [] };
  await diskList(deep, empty, [view("desk/top.txt")], true);
  await diskList(empty, deep, [view("agents/top.txt")], true);
  await diskList(empty, empty, [], false);
});
