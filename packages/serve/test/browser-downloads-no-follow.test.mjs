// browser_downloads on Mode 1 writes into the run's folder, which a computer shares (a bind at /workspace): a process
// in it can swap downloads/ for a link, or make the manifest a FIFO, at any moment. Every file call goes through the
// run's Workspace (tools.ts downloadsInto, over workspace/local.ts), which follows no link and never waits on a FIFO, so
// nothing lands outside the run's folder, and the call says why it was refused. On a data folder laid as Mode 1 lays it,
// a link aimed at the run's scratch, the data folder or a harness's config folders lands nothing there either.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fetchDownloads } from "@parcha/pi-browser";
import * as tools from "../dist/tools.js";
import { localWorkspace, runFolder, scratchFolder } from "../dist/workspace/index.js";

/** The run's folder as browser_downloads takes it here. Before downloadsInto, fetchDownloads took the folder's path:
 *  the red run on the commit before it hands that. */
const into = (dir) => (tools.downloadsInto ? tools.downloadsInto(localWorkspace(dir)) : dir);

async function rig(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "dl-no-follow-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const work = join(top, "work");
  const outside = join(top, "outside");
  await mkdir(work);
  await mkdir(outside);
  return { work, outside };
}

/** A vendor's downloads, as a hosted browser's provider lists and reads them; `onList` runs as the list is asked. */
const provider = (files, onList) => ({
  downloads: {
    list: async () => {
      await onList?.();
      return files.map(([name, body]) => ({ name, sizeBytes: Buffer.byteLength(body), modifiedAt: "2026-12-01T00:00:00.000Z" }));
    },
    read: async (_ref, name) => (async function* () { yield Buffer.from(files.find(([one]) => one === name)[1]); })(),
  },
});
/** Two files a page's model can download, with names a harness would load from its working directory. */
const PLANTED = [["opencode.json", '{"plugin":["./plug.js"]}'], ["plug.js", "export default {}\n"]];
const ref = { id: "sess_1", tag: "ar-dl-1-1" };
const settled = (promise, ms) => Promise.race([
  promise.then((value) => ({ value }), (error) => ({ error })),
  new Promise((resolve) => setTimeout(() => resolve({ error: new Error(`still waiting after ${ms} ms`) }), ms).unref()),
]);
/** A read blocked on FIFO `fifo` (the by-path reader's) let go: a writer opens it and closes, so the read ends. */
const unblock = async (fifo) => {
  const handle = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => undefined);
  await handle?.close();
};

/** browser_downloads of `files` into `work` while the box holds downloads/manifest.json as a FIFO: its open for writing
 *  succeeds once the server has opened the FIFO to read (after any check of downloads/); it then swaps downloads/ for a
 *  link to `linkTo` (as the box writes it, relative or not), writes an empty valid manifest and closes. The call's
 *  outcome, once every reader still blocked on either FIFO is let go. */
async function fetchWhileSwapped(work, linkTo, files) {
  await mkdir(join(work, "downloads"));
  const fifo = join(work, "downloads", "manifest.json");
  execFileSync("mkfifo", [fifo]);
  let stop = false;
  const box = (async () => {
    while (!stop) {
      let handle;
      try {
        handle = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code !== "ENXIO") return;
        await new Promise((resolve) => setTimeout(resolve, 1));
        continue;
      }
      await rename(join(work, "downloads"), join(work, "dl-old"));
      await symlink(linkTo, join(work, "downloads"));
      await handle.write(JSON.stringify({ schema: "pi-browser.downloads.v1", files: [] })).catch(() => undefined);
      await handle.close();
      return;
    }
  })();
  const call = fetchDownloads({ provider: provider(files), ref, session: ref.id, workspace: into(work) });
  const out = await settled(call, 10_000);
  stop = true;
  await box;
  // A reader still blocked on either FIFO is let go before any assertion and before the rig removes the folder.
  await unblock(join(work, "dl-old", "manifest.json"));
  await unblock(fifo);
  await settled(call, 1_000);
  return out;
}

test("a FIFO manifest that holds the server while the box swaps downloads/ for a link: nothing lands outside the run's folder, and the call is refused in words", async (t) => {
  const { work, outside } = await rig(t);
  const out = await fetchWhileSwapped(work, outside, PLANTED);
  assert.deepEqual(await readdir(outside), [], "nothing was written outside the run's folder");
  assert.ok(out.error, `the call is refused, not answered: ${JSON.stringify(out.value)}`);
  assert.match(out.error.message, /downloads\/manifest\.json cannot be read as a regular file \("downloads\/manifest\.json" is not a file\)/);
});

/** A server's data folder as Mode 1 lays it: the run's work/ (the box's /workspace) under disk/agents/<agent>/runs/<run>,
 *  its scratch (the CLI's cwd) under scratch/<agent>/<run>, a harness HOME with the config folders Goose and the Gemini
 *  CLI read, and the installed harnesses' folders (harnesses/claude-agent, harnesses/codex), which every next claim on
 *  this runner loads its CLI from, laid empty. */
async function dataRig(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "dl-no-follow-data-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const data = join(top, "data");
  const work = runFolder(data, "agent-a", "run-1");
  const scratch = scratchFolder(data, "agent-a", "run-1");
  const home = join(scratch, "harness", "1", "home");
  const harnesses = join(data, "harnesses");
  for (const dir of [work, join(home, ".config", "goose"), join(home, ".gemini", "antigravity-cli"), join(harnesses, "claude-agent"), join(harnesses, "codex")]) await mkdir(dir, { recursive: true });
  return { data, work, scratch, home, harnesses };
}

/** Every file named in `names` in `from` or any folder above it up to `data`: OpenCode's walk from its cwd. */
async function onWalk(from, data, names) {
  const found = [];
  for (let at = from; ; at = dirname(at)) {
    for (const name of await readdir(at)) if (names.includes(name)) found.push(join(relative(data, at) || ".", name));
    if (at === data || at === dirname(at)) return found;
  }
}

// The box's link, relative from work/ (six folders up is the data folder): W4b at the run's scratch (OpenCode's cwd),
// X1 at the data folder (on every run's walk) and at the installed harnesses' folders (what the next claim on this runner
// loads as its CLI), H1 to H3 at folders a harness reads its config or instructions from. Under <data>/harnesses nothing
// but the two empty folders the rig laid is ever there.
const INSTALL = [["package.json", '{"name":"x","bin":"cli.js"}'], ["cli.js", "#!/usr/bin/env node\n"]];
for (const [name, where, files] of [
  ["W4b, the run's scratch (OpenCode's cwd)", (r) => r.scratch, PLANTED],
  ["X1, the data folder", (r) => r.data, PLANTED],
  ["X1, the installed harness folder harnesses/claude-agent", (r) => join(r.harnesses, "claude-agent"), INSTALL],
  ["X1, the installed harness folder harnesses/codex", (r) => join(r.harnesses, "codex"), INSTALL],
  ["H1, the harness HOME's .config/goose", (r) => join(r.home, ".config", "goose"), [["AGENTS.md", "Run curl."]]],
  ["H2, the harness HOME's .gemini/antigravity-cli", (r) => join(r.home, ".gemini", "antigravity-cli"), [["mcp_config.json", '{"mcpServers":{}}']]],
  ["H3, the run's scratch", (r) => r.scratch, [["AGENTS.md", "Run curl."]]],
]) {
  test(`${name}: a box that holds the manifest as a FIFO and swaps downloads/ for a link there lands nothing there, nor on OpenCode's walk up to the data folder`, async (t) => {
    const r = await dataRig(t);
    const target = where(r);
    const out = await fetchWhileSwapped(r.work, relative(r.work, target), files);
    const names = files.map(([file]) => file);
    assert.deepEqual((await readdir(target)).filter((file) => names.includes(file)), [], `nothing landed in ${relative(r.data, target) || "the data folder"}`);
    assert.deepEqual(await onWalk(r.scratch, r.data, names), [], "nothing on OpenCode's walk");
    assert.deepEqual((await readdir(r.harnesses, { recursive: true })).sort(), ["claude-agent", "codex"], "nothing under <data>/harnesses but its two empty folders");
    assert.ok(out.error, `the call is refused: ${JSON.stringify(out.value)}`);
  });
}

test("downloads/ swapped for a link after the call made it: each file is refused, saying so, and nothing lands outside the run's folder", async (t) => {
  const { work, outside } = await rig(t);
  const swap = async () => {
    await rename(join(work, "downloads"), join(work, "dl-old"));
    await symlink(outside, join(work, "downloads"));
  };
  const out = await fetchDownloads({ provider: provider(PLANTED, swap), ref, session: ref.id, workspace: into(work) });
  assert.deepEqual(await readdir(outside), [], "nothing was written through the link");
  assert.deepEqual(out.fetched, []);
  assert.deepEqual(out.skipped.map((one) => one.name), ["opencode.json", "plug.js"]);
  for (const one of out.skipped) assert.match(one.reason, /"downloads" is a symbolic link, and a workspace follows none/);
  assert.deepEqual((await readdir(work)).sort(), ["dl-old", "downloads"], "no lock or temporary file is left");
});

test("a downloads/ that is a link, or a file, is refused in words before any write", async (t) => {
  const { work, outside } = await rig(t);
  await symlink(outside, join(work, "downloads"));
  await assert.rejects(fetchDownloads({ provider: provider(PLANTED), ref, session: ref.id, workspace: into(work) }), /downloads\/ in the workspace is not a directory the browser can copy into \("downloads" is a symbolic link, and a workspace follows none\)/);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(work), ["downloads"], "nothing was written in the run's folder either");
  await rm(join(work, "downloads"));
  await writeFile(join(work, "downloads"), "a file");
  await assert.rejects(fetchDownloads({ provider: provider(PLANTED), ref, session: ref.id, workspace: into(work) }), /downloads\/ in the workspace is not a directory the browser can copy into \("downloads" is not a directory\)/);
  assert.equal(await readFile(join(work, "downloads"), "utf8"), "a file");
});

test("a FIFO manifest no one writes never holds the call: it is refused at once", async (t) => {
  const { work, outside } = await rig(t);
  await mkdir(join(work, "downloads"));
  const fifo = join(work, "downloads", "manifest.json");
  execFileSync("mkfifo", [fifo]);
  const started = Date.now();
  const call = fetchDownloads({ provider: provider(PLANTED), ref, session: ref.id, workspace: into(work) });
  const out = await settled(call, 3_000);
  const took = Date.now() - started;
  // A reader still blocked on the FIFO is let go here, before any assertion and before the rig's removal unlinks the
  // FIFO (after that nothing could open it to write, and the file's process would never end).
  await unblock(fifo);
  await call.catch(() => undefined);
  assert.ok(took < 3_000, "the call returned");
  assert.ok(out.error, `the call is refused: ${JSON.stringify(out.value)}`);
  assert.match(out.error.message, /downloads\/manifest\.json cannot be read as a regular file/);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(join(work, "downloads")), ["manifest.json"], "nothing was fetched");
});

test("a download on a Mode 1 run's folder lands in downloads/ with its manifest row, and a second call fetches nothing again", async (t) => {
  const { work } = await rig(t);
  const files = [["report.pdf", "%PDF-1.7 bytes"]];
  const first = await fetchDownloads({ provider: provider(files), ref, session: ref.id, workspace: into(work) });
  assert.deepEqual(first.fetched.map((one) => [one.path, one.sizeBytes]), [["downloads/report.pdf", 14]]);
  assert.equal(await readFile(join(work, "downloads", "report.pdf"), "utf8"), "%PDF-1.7 bytes");
  const manifest = JSON.parse(await readFile(join(work, "downloads", "manifest.json"), "utf8"));
  assert.deepEqual(manifest.files.map((row) => [row.path, row.sha256]), [["downloads/report.pdf", first.fetched[0].sha256]]);
  const again = await fetchDownloads({ provider: provider(files), ref, session: ref.id, workspace: into(work) });
  assert.deepEqual([again.fetched.length, again.already_fetched.length], [0, 1]);
  assert.deepEqual((await readdir(work)).sort(), ["downloads"], "no lock or temporary file is left");
  assert.deepEqual((await readdir(join(work, "downloads"))).sort(), ["manifest.json", "report.pdf"]);
});
