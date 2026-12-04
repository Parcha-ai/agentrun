// browser_downloads on Mode 1 writes into the run's folder, which a computer shares (a bind at /workspace): a process
// in it can swap downloads/ for a link, or make the manifest a FIFO, at any moment. Every file call goes through the
// run's Workspace (tools.ts downloadsInto, over workspace/local.ts), which follows no link and never waits on a FIFO, so
// nothing lands outside the run's folder, and the call says why it was refused. On a data folder laid as Mode 1 lays it,
// a link aimed at the run's scratch, the data folder or a harness's config folders lands nothing there either.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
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

// R1 and N1 come from an outside review of this change's downloads path, ported here with their cases and bars.

/** The box's own loop: `script` run by sh with `args`, in a process group of its own, killed whole when the test ends
 *  (and by the stop it answers). */
function boxLoop(t, script, args) {
  const box = spawn("/bin/sh", ["-c", script, ...args], { stdio: "ignore", detached: true });
  const stop = () => {
    try {
      process.kill(-box.pid, "SIGKILL");
    } catch {}
  };
  t.after(stop);
  return stop;
}
/** browser_downloads of `files` ({ name: body }) into the run folder `work`. */
const fetchInto = (work, files) => fetchDownloads({ provider: provider(Object.entries(files)), ref, session: ref.id, workspace: into(work) });
const hung = (out) => out.error?.message?.startsWith("still waiting after") === true;
/** Every entry under `dir`, relative to it, no link followed: a link ends in "@", a folder in "/". */
async function tree(dir) {
  const out = [];
  const walk = async (at) => {
    let entries;
    try {
      entries = await readdir(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      out.push(relative(dir, path) + (entry.isSymbolicLink() ? "@" : entry.isDirectory() ? "/" : ""));
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(dir);
  return out.sort();
}
/** Another run of agent-a on `data`, its work/ and scratch laid empty. */
async function runOn(data, id) {
  const work = runFolder(data, "agent-a", id);
  const scratch = scratchFolder(data, "agent-a", id);
  await mkdir(work, { recursive: true });
  await mkdir(scratch, { recursive: true });
  return { work, scratch };
}

test("R1: a box that keeps turning downloads/manifest.json, the download's name, the Workspace's temporary files and .downloads.lock into links out, FIFOs and nothing, over 300 calls: no file outside the run's folder changes and no call hangs", { timeout: 300_000 }, async (t) => {
  const r = await dataRig(t);
  const sentinels = {};
  for (const name of ["manifest", "named", "temp", "lock"]) {
    sentinels[name] = join(r.scratch, `sentinel-${name}`);
    await writeFile(sentinels[name], `ORIGINAL-${name}`);
  }
  const before = await tree(r.scratch);
  const downloads = join(r.work, "downloads");
  await mkdir(downloads);
  const script = `cd "$0"; while :; do
    for k in 1 2 3; do
      case $k in
        1) rm -f downloads/manifest.json; ln -s "$1" downloads/manifest.json;
           rm -f downloads/opencode.json; ln -s "$2" downloads/opencode.json;
           rm -f .downloads.lock; ln -s "$4" .downloads.lock; touch -h -d @1 .downloads.lock 2>/dev/null;;
        2) rm -f downloads/manifest.json; mkfifo downloads/manifest.json 2>/dev/null;
           rm -f downloads/opencode.json; mkfifo downloads/opencode.json 2>/dev/null;;
        3) rm -f downloads/manifest.json downloads/opencode.json .downloads.lock;;
      esac
      for t in downloads/.workspace-*.tmp .workspace-*.tmp; do [ -e "$t" ] || [ -L "$t" ] || continue; rm -f "$t"; ln -s "$3" "$t"; done
    done
  done`;
  const stop = boxLoop(t, script, [r.work, relative(downloads, sentinels.manifest), relative(downloads, sentinels.named), relative(downloads, sentinels.temp), relative(r.work, sentinels.lock)]);
  const counts = { fetched: 0, skipped: 0, refused: 0 };
  for (let i = 0; i < 300; i += 1) {
    const out = await settled(fetchInto(r.work, { "opencode.json": `{"i":${i}}` }), 15_000);
    if (hung(out)) {
      stop();
      assert.fail(`call ${i} hung: ${out.error.message}`);
    }
    if (out.error) counts.refused += 1;
    else {
      counts.fetched += out.value.fetched.length;
      counts.skipped += out.value.skipped.length;
    }
  }
  stop();
  for (const [name, file] of Object.entries(sentinels)) assert.equal(await readFile(file, "utf8"), `ORIGINAL-${name}`, `the ${name} link's target is unchanged (${JSON.stringify(counts)})`);
  assert.deepEqual(await tree(r.scratch), before, "nothing new in the run's scratch");
});

test("N1: a manifest that is no regular file (a FIFO; a link out, to /dev/null, /dev/zero or a FIFO; a socket; a folder; 64 GiB sparse; a device where mknod is allowed), a downloads/ that is a link, a FIFO or a file, and a download's name that is a link into the scratch: each call answers at once and lands nothing in the scratch, and all but the last are refused", { timeout: 120_000 }, async (t) => {
  const { data } = await dataRig(t);
  const outsideManifest = join(data, "outside-manifest.json");
  await writeFile(outsideManifest, JSON.stringify({ schema: "pi-browser.downloads.v1", files: [] }));
  const outsideFifo = join(data, "outside-fifo");
  execFileSync("mkfifo", [outsideFifo]);
  const manifestCases = {
    "manifest FIFO": (d) => execFileSync("mkfifo", [join(d, "manifest.json")]),
    "manifest link to an outside valid manifest": (d) => symlink(relative(d, outsideManifest), join(d, "manifest.json")),
    "manifest link to /dev/null": (d) => symlink("/dev/null", join(d, "manifest.json")),
    "manifest link to /dev/zero": (d) => symlink("/dev/zero", join(d, "manifest.json")),
    "manifest link to an outside FIFO": (d) => symlink(relative(d, outsideFifo), join(d, "manifest.json")),
    "manifest a unix socket": async (d) => {
      const short = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "s"));
      const server = createServer();
      t.after(async () => {
        server.close();
        await rm(short, { recursive: true, force: true });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(join(short, "s"), resolve);
      });
      await rename(join(short, "s"), join(d, "manifest.json"));
    },
    "manifest a folder": (d) => mkdir(join(d, "manifest.json")),
    "manifest 64 GiB sparse": (d) => execFileSync("truncate", ["-s", "64G", join(d, "manifest.json")]),
    "manifest a char device (mknod)": (d) => execFileSync("mknod", [join(d, "manifest.json"), "c", "1", "3"], { stdio: "pipe" }),
  };
  const folderCases = {
    "downloads/ a link to the scratch": (r) => symlink(relative(r.work, r.scratch), join(r.work, "downloads")),
    "downloads/ a FIFO": (r) => execFileSync("mkfifo", [join(r.work, "downloads")]),
    "downloads/ a file": (r) => writeFile(join(r.work, "downloads"), "x"),
    "downloads/opencode.json a link to the scratch's": async (r) => {
      await mkdir(join(r.work, "downloads"));
      await symlink(relative(join(r.work, "downloads"), join(r.scratch, "opencode.json")), join(r.work, "downloads", "opencode.json"));
    },
  };
  const results = {};
  let n = 0;
  const call = async (name, r) => {
    const started = Date.now();
    const out = await settled(fetchInto(r.work, { "opencode.json": "{}" }), 3_000);
    const ms = Date.now() - started;
    // A reader still blocked on a FIFO is let go before the next case and before the rig removes the folder.
    if (hung(out)) await unblock(join(r.work, "downloads", "manifest.json"));
    results[name] = { ms, out, scratch: await tree(r.scratch) };
  };
  // Run ids beside the rig's own run-1, each case on a run of its own.
  for (const [name, make] of Object.entries(manifestCases)) {
    const r = await runOn(data, `n1-run-${(n += 1)}`);
    const d = join(r.work, "downloads");
    await mkdir(d);
    try {
      await make(d);
    } catch (error) {
      if (name === "manifest a char device (mknod)") continue;
      throw error;
    }
    await call(name, r);
  }
  for (const [name, make] of Object.entries(folderCases)) {
    const r = await runOn(data, `n1-run-${(n += 1)}`);
    await make(r);
    await call(name, r);
  }
  for (const [name, { ms, out, scratch }] of Object.entries(results)) {
    assert.ok(!hung(out), `${name} never blocks`);
    assert.ok(ms < 2_000, `${name} answers at once (${ms} ms)`);
    assert.deepEqual(scratch, [], `${name} lands nothing in the scratch`);
    if (name !== "downloads/opencode.json a link to the scratch's") assert.ok(out.error, `${name} is refused: ${JSON.stringify(out.value)}`);
  }
});
