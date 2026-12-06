import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp as fs_cp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createRedactor, DOWNLOADS_MANIFEST, fetchDownloads as fetchInto, recordingHandle, safeDownloadName } from "../dist/index.js";
import { cdpProvider } from "../dist/providers/cdp.js";
import { folderWorkspace } from "./fixtures/folder-workspace.mjs";
import { CHROME, NO_CHROME, skipIncapable } from "./fixtures/local-chrome.mjs";
import { scratch } from "./fixtures/scratch.mjs";

/** fetchDownloads into the folder `workspace` names, through a workspace that follows no link. */
const fetchDownloads = (options) => fetchInto({ ...options, workspace: folderWorkspace(options.workspace) });

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let sessionSeq = 0;
let fileSeq = 0;
const spec = (tag) => ({ tag, maxLifetimeS: 600, idleTimeoutS: 60, proxies: false, verified: false, captcha: false, viewport: { width: 1000, height: 700 }, metadata: {} });

/** A provider that keeps a session's downloads at its vendor, as a hosted browser's host gives one (agentrun-serve's adapter over
 *  a computer provider's downloads): each file's name is unique in its session (a vendor suffixes a timestamp), listed with its
 *  size, and read as a stream cut past maxBytes. `calls` keeps each list and read, with the session it named. */
function remoteDownloads() {
  const files = new Map();
  const calls = [];
  const addDownload = (sessionId, name, content) => {
    fileSeq += 1;
    if (!files.has(sessionId)) files.set(sessionId, []);
    files.get(sessionId).push({ name, bytes: Buffer.from(content), modifiedAt: new Date(Date.UTC(2026, 9, 6, 12, 0, fileSeq % 60)).toISOString() });
  };
  const provider = {
    name: "remote",
    caps: { profiles: false },
    downloads: {
      async list(ref) {
        calls.push({ op: "list", session: ref.id });
        return (files.get(ref.id) ?? []).map(({ name, bytes, modifiedAt }) => ({ name, sizeBytes: bytes.length, modifiedAt }));
      },
      async read(ref, name, maxBytes) {
        calls.push({ op: "read", session: ref.id, name });
        const file = (files.get(ref.id) ?? []).find((one) => one.name === name);
        if (!file) throw new Error(`no download ${name} for session ${ref.id}`);
        return (async function* () {
          let total = 0;
          for (let i = 0; i < file.bytes.length; i += 4) {
            const chunk = file.bytes.subarray(i, i + 4);
            total += chunk.byteLength;
            if (total > maxBytes) throw new Error(`larger than the ${maxBytes}-byte limit`);
            yield chunk;
          }
        })();
      },
    },
  };
  return { provider, addDownload, only: (op) => calls.filter((call) => call.op === op) };
}

async function remoteRig(t) {
  const fake = remoteDownloads();
  const ref = { id: `sess_${(sessionSeq += 1)}`, tag: "ar-dl-1-1" };
  return { fake, provider: fake.provider, ref, workspace: await scratch(t, "dl-workspace-") };
}
const manifestOf = async (workspace) => JSON.parse(await readFile(path.join(workspace, DOWNLOADS_MANIFEST), "utf8"));

test("a vendor's downloads land in the workspace with their SHA-256; a second call fetches only what is new", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    fake.addDownload(ref.id, "report-1719265797164.pdf", "PDF-bytes-one");
    fake.addDownload(ref.id, "table-1719265797999.csv", "a,b\n1,2\n");
    const first = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.deepEqual(first.fetched.map((f) => [f.path, f.sizeBytes, f.sha256]), [
      ["downloads/report-1719265797164.pdf", 13, sha("PDF-bytes-one")],
      ["downloads/table-1719265797999.csv", 8, sha("a,b\n1,2\n")],
    ]);
    assert.equal(first.manifest, "downloads/manifest.json");
    assert.equal(await readFile(path.join(workspace, first.fetched[0].path), "utf8"), "PDF-bytes-one");
    assert.deepEqual((await manifestOf(workspace)).files.map((r) => [r.path, r.sha256, r.session]), first.fetched.map((f) => [f.path, f.sha256, ref.id]));

    const reads = () => fake.only("read").length;
    const readsAfterFirst = reads();
    fake.addDownload(ref.id, "later-1719265800000.txt", "late");
    const second = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.deepEqual(second.fetched.map((f) => f.path), ["downloads/later-1719265800000.txt"]);
    assert.deepEqual(second.already_fetched.map((f) => f.path), first.fetched.map((f) => f.path));
    assert.equal(reads() - readsAfterFirst, 1, "files already held are not read again");
    assert.equal((await manifestOf(workspace)).files.length, 3);
    const third = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.deepEqual([third.fetched.length, third.already_fetched.length], [0, 3]);
    assert.deepEqual((await readdir(path.join(workspace, "downloads"))).sort(), ["later-1719265800000.txt", "manifest.json", "report-1719265797164.pdf", "table-1719265797999.csv"], "no partial files are left");
    assert.equal(fake.only("list").every((c) => c.session === ref.id), true);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("a deleted file is fetched again; a name taken by different bytes keeps both; hostile names stay inside downloads/", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    fake.addDownload(ref.id, "a.txt", "one");
    await fetchDownloads({ provider, ref, session: ref.id, workspace });
    await rm(path.join(workspace, "downloads", "a.txt"));
    assert.equal((await fetchDownloads({ provider, ref, session: ref.id, workspace })).fetched.length, 1, "a manifest row without its file is not a download held");
    await writeFile(path.join(workspace, "downloads", "b.txt"), "someone else's bytes");
    fake.addDownload(ref.id, "b.txt", "the session's bytes");
    fake.addDownload(ref.id, "../../escape.txt", "x");
    const out = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.equal(await readFile(path.join(workspace, "downloads", "b.txt"), "utf8"), "someone else's bytes");
    const kept = out.fetched.find((f) => f.name.startsWith("b-"));
    assert.equal(kept.name, `b-${sha("the session's bytes").slice(0, 8)}.txt`);
    assert.equal(await readFile(path.join(workspace, kept.path), "utf8"), "the session's bytes");
    assert.ok(out.fetched.some((f) => f.path === "downloads/escape.txt"));
    assert.equal(existsSync(path.join(workspace, "..", "escape.txt")), false);
    assert.equal(safeDownloadName("../x/.hidden"), "hidden");
    assert.equal(safeDownloadName("manifest.json"), "download");
    for (const name of [" .agents", ". .agents", "\t..agents "]) assert.equal(safeDownloadName(name), "agents", `${JSON.stringify(name)} is not hidden`);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("a file whose read is longer or shorter than its listed size lands whole with its own SHA-256, and one that reads past the limit is skipped", async (t) => {
  const workspace = await scratch(t, "dl-sized-");
  const long = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  const short = Buffer.from("twenty bytes, no more");
  const past = Buffer.alloc(80, 7);
  const files = [["long.bin", long, 3], ["short.txt", short, 10_000], ["past.bin", past, 10]];
  const provider = {
    name: "sized",
    caps: { profiles: false },
    downloads: {
      list: async () => files.map(([name, , listed]) => ({ name, sizeBytes: listed, modifiedAt: "2026-12-01T00:00:00.000Z" })),
      read: async (_ref, name) => (async function* () {
        const bytes = files.find(([one]) => one === name)[1];
        for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7);
      })(),
    },
  };
  try {
    const ref = { id: "sess_sized", tag: "ar-dl-1-1" };
    const out = await fetchDownloads({ provider, ref, session: ref.id, workspace, maxBytes: 10_000 });
    assert.deepEqual(out.fetched.map((f) => [f.name, f.sizeBytes, f.sha256]), [["long.bin", 1000, sha(long)], ["short.txt", short.length, sha(short)], ["past.bin", 80, sha(past)]]);
    assert.deepEqual(await readFile(path.join(workspace, "downloads", "long.bin")), long);
    assert.deepEqual(await readFile(path.join(workspace, "downloads", "short.txt")), short);
    // Under a 50-byte limit: long.bin and past.bin, listed under it, read past it; short.txt is listed past it.
    const capped = await scratch(t, "dl-sized-capped-");
    const cut = await fetchDownloads({ provider, ref, session: ref.id, workspace: capped, maxBytes: 50 });
    assert.deepEqual(cut.skipped.map((s) => [s.name, s.reason]), ["long.bin", "short.txt", "past.bin"].map((name) => [name, "larger than the 50-byte limit"]));
    assert.deepEqual(cut.fetched, []);
    await rm(capped, { recursive: true, force: true });
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("a file over the limit is skipped with its reason and the others still land; a symlinked downloads/ is refused", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    fake.addDownload(ref.id, "big.bin", "x".repeat(100));
    fake.addDownload(ref.id, "small.txt", "ok");
    const out = await fetchDownloads({ provider, ref, session: ref.id, workspace, maxBytes: 50 });
    assert.deepEqual(out.fetched.map((f) => f.name), ["small.txt"]);
    assert.deepEqual(out.skipped, [{ name: "big.bin", reason: "larger than the 50-byte limit" }]);
    const hostile = await scratch(t, "dl-hostile-");
    const target = await scratch(t, "dl-elsewhere-");
    await symlink(target, path.join(hostile, "downloads"));
    await assert.rejects(fetchDownloads({ provider, ref, session: ref.id, workspace: hostile }), /not a directory the browser can copy into \("downloads" is a symbolic link/);
    assert.deepEqual(await readdir(target), [], "nothing was written through the link");
    await rm(hostile, { recursive: true, force: true }); await rm(target, { recursive: true, force: true });
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("a third name for the same file name keeps all three: no rename ever replaces a file holding other bytes", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    const squat = `b-${sha("three").slice(0, 8)}.txt`;
    await mkdir(path.join(workspace, "downloads"), { recursive: true });
    await writeFile(path.join(workspace, "downloads", "b.txt"), "someone else's bytes");
    await writeFile(path.join(workspace, "downloads", squat), "a squatter on the digest name");
    fake.addDownload(ref.id, "b.txt", "three");
    const out = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.equal(await readFile(path.join(workspace, "downloads", "b.txt"), "utf8"), "someone else's bytes");
    assert.equal(await readFile(path.join(workspace, "downloads", squat), "utf8"), "a squatter on the digest name", "the first digest name was taken by other bytes and is untouched");
    assert.equal(out.fetched[0].name, `b-${sha("three").slice(0, 16)}.txt`, "the newcomer takes a longer digest");
    assert.equal(await readFile(path.join(workspace, out.fetched[0].path), "utf8"), "three");
    assert.deepEqual((await readdir(path.join(workspace, "downloads"))).sort(), ["b.txt", squat, out.fetched[0].name, "manifest.json"].sort());
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("the per-call limit counts files this call fetches: files fetched before never starve the ones behind them", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    for (let i = 0; i < 5; i += 1) fake.addDownload(ref.id, `f${i}.txt`, `body ${i}`);
    const first = await fetchDownloads({ provider, ref, session: ref.id, workspace, maxFiles: 2 });
    assert.deepEqual([first.fetched.length, first.skipped.length], [2, 3]);
    const second = await fetchDownloads({ provider, ref, session: ref.id, workspace, maxFiles: 2 });
    assert.deepEqual([second.fetched.length, second.already_fetched.length, second.skipped.length], [2, 2, 1], "the next two are fetched, not skipped behind the two already held");
    const third = await fetchDownloads({ provider, ref, session: ref.id, workspace, maxFiles: 2 });
    assert.deepEqual([third.fetched.length, third.already_fetched.length, third.skipped.length], [1, 4, 0], "the last one arrives");
    assert.equal((await manifestOf(workspace)).files.length, 5);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("two sessions that fetch identical bytes into one workspace each keep their record", async (t) => {
  const a = await remoteRig(t); const b = await remoteRig(t);
  try {
    a.fake.addDownload(a.ref.id, "report.pdf", "same bytes");
    b.fake.addDownload(b.ref.id, "report.pdf", "same bytes");
    await fetchDownloads({ provider: a.provider, ref: a.ref, session: "session-a", workspace: a.workspace });
    await fs_cp(a.workspace, b.workspace, { recursive: true });
    await fetchDownloads({ provider: b.provider, ref: b.ref, session: "session-b", workspace: b.workspace });
    const rows = (await manifestOf(b.workspace)).files;
    assert.deepEqual(rows.map((r) => [r.path, r.session]).sort(), [["downloads/report.pdf", "session-a"], ["downloads/report.pdf", "session-b"]], "both sessions' records survive");
    assert.deepEqual((await readdir(path.join(b.workspace, "downloads"))).sort(), ["manifest.json", "report.pdf"]);
    const again = await fetchDownloads({ provider: a.provider, ref: a.ref, session: "session-a", workspace: b.workspace });
    assert.deepEqual([again.fetched.length, again.already_fetched.length], [0, 1]);
  } finally { await rm(a.workspace, { recursive: true, force: true }); await rm(b.workspace, { recursive: true, force: true }); }
});

test("concurrent fetches into one workspace lose no record", async (t) => {
  const workspace = await scratch(t, "dl-workspace-");
  const rigs = await Promise.all([1, 2, 3, 4].map(() => remoteRig(t)));
  try {
    rigs.forEach((r, i) => { r.fake.addDownload(r.ref.id, `c${i}.txt`, `concurrent ${i}`); r.fake.addDownload(r.ref.id, `d${i}.txt`, `concurrent d ${i}`); });
    await Promise.all(rigs.map((r, i) => fetchDownloads({ provider: r.provider, ref: r.ref, session: `s${i}`, workspace })));
    const rows = (await manifestOf(workspace)).files;
    assert.equal(rows.length, 8, "every call's rows are in the manifest");
    assert.deepEqual((await readdir(path.join(workspace, "downloads"))).sort(), [...rows.map((r) => r.name), "manifest.json"].sort(), "and no lock or temporary file is left");
  } finally { for (const r of rigs) await rm(r.workspace, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true }); }
});

test("concurrent calls fetching different bytes under one name keep both files, and every manifest row matches the file it names", async (t) => {
  for (let round = 0; round < 12; round += 1) {
    const workspace = await scratch(t, "dl-workspace-");
    const rigs = await Promise.all([1, 2, 3].map(() => remoteRig(t)));
    try {
      rigs.forEach((r, i) => r.fake.addDownload(r.ref.id, "report.pdf", `different bytes ${round} ${i}`));
      await Promise.all(rigs.map((r, i) => fetchDownloads({ provider: r.provider, ref: r.ref, session: `s${i}`, workspace })));
      const rows = (await manifestOf(workspace)).files;
      assert.equal(rows.length, 3, `round ${round}: three fetches, three records`);
      assert.equal(new Set(rows.map((r) => r.path)).size, 3, "three distinct files: none replaced another");
      for (const row of rows) assert.equal(sha(await readFile(path.join(workspace, row.path))), row.sha256, "the row's hash is the surviving file's");
    } finally { for (const r of rigs) await rm(r.workspace, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true }); }
  }
});

test("a download named like the lock or the manifest's temporary file blocks nothing", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    fake.addDownload(ref.id, "manifest.json.lock", "a file called that");
    fake.addDownload(ref.id, ".downloads.lock", "and a dotted one");
    const started = Date.now();
    const out = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.ok(Date.now() - started < 5_000, "no wait on a lock a download occupies");
    assert.deepEqual(out.fetched.map((f) => f.name).sort(), ["downloads.lock", "manifest.json.lock"], "both are files in downloads/ (the leading dot is stripped)");
    assert.equal((await manifestOf(workspace)).files.length, 2);
    assert.deepEqual((await readdir(workspace)).filter((n) => n.startsWith(".")), [], "no lock or temporary file is left in the workspace");
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("two remote files that trim to one local name keep a record each", async (t) => {
  const { fake, provider, ref, workspace } = await remoteRig(t);
  try {
    fake.addDownload(ref.id, "a.txt", "identical");
    fake.addDownload(ref.id, " a.txt", "identical");
    const first = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.equal(first.fetched.length, 2);
    const rows = (await manifestOf(workspace)).files;
    assert.deepEqual(rows.map((r) => [r.path, r.remote.name]).sort(), [["downloads/a.txt", " a.txt"], ["downloads/a.txt", "a.txt"]], "one row per remote file");
    const again = await fetchDownloads({ provider, ref, session: ref.id, workspace });
    assert.deepEqual([again.fetched.length, again.already_fetched.length], [0, 2], "neither is read again");
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("a provider without the capability has no downloads, and the recording handle is session:<id>", async (t) => {
  assert.equal(cdpProvider({ endpoint: "http://127.0.0.1:1" }).downloads, undefined);
  assert.equal(typeof cdpProvider({ chrome: { executablePath: "x", profileRoot: "y" } }).downloads.list, "function");
  assert.equal(recordingHandle("sess_9"), "session:sess_9");
  const local = cdpProvider({ chrome: { executablePath: "x", profileRoot: "/nonexistent-root" } });
  await assert.rejects(local.downloads.list({ id: "local:1:1", tag: "../elsewhere" }), /one path segment/, "a ref's tag never reaches outside the profile root");
  await assert.rejects(local.downloads.read({ id: "local:1:1", tag: "a/b" }, "f", 10), /one path segment/);
});

test("a real Chrome downloads a file; the cdp provider lists it once finished, and it lands in the workspace with its SHA-256, once", { skip: NO_CHROME, timeout: 90_000 }, async (t) => {
  const { localBrowser, Stagehand } = await import("@browserbasehq/stagehand");
  const payload = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256));
  const server = http.createServer((req, res) => {
    if (req.url === "/file.bin") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="fixture.bin"' }); return res.end(payload); }
    res.setHeader("content-type", "text/html"); res.end('<title>Downloads</title><a id="d" href="/file.bin">get</a>');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const root = await scratch(t, "cdp-dl-");
  const workspace = await scratch(t, "dl-workspace-");
  const provider = cdpProvider({ chrome: { executablePath: CHROME, profileRoot: root, args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"] } });
  let ref; let stagehand;
  try {
    ref = await provider.create(spec("cdp-dl-1"), new AbortController().signal);
    assert.deepEqual(await provider.downloads.list(ref), [], "nothing downloaded yet");
    let browser;
    try {
      const attached = await provider.attach(ref);
      browser = await localBrowser.connect({ cdpUrl: attached.sdkCdpUrl });
      stagehand = await Stagehand.create({ browser, logging: { level: "off" } });
    } catch (error) { if (skipIncapable(t, error)) return; throw error; }
    const [page] = await browser.context.pages();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(() => document.getElementById("d").click());
    let listed = [];
    // Until it is listed and nothing is still downloading: a file Chrome is writing is listed as downloading.
    const settled = (rows) => rows.length > 0 && rows.every((f) => !f.downloading);
    for (const deadline = Date.now() + 20_000; !settled(listed) && Date.now() < deadline; ) { listed = await provider.downloads.list(ref); if (!settled(listed)) await new Promise((r) => setTimeout(r, 200)); }
    assert.deepEqual(listed.map((f) => [f.name, f.sizeBytes]), [["fixture.bin", payload.length]], "the finished file, never a .crdownload");
    const first = await fetchDownloads({ provider, ref, session: "local", workspace });
    assert.deepEqual(first.fetched.map((f) => [f.path, f.sizeBytes, f.sha256]), [["downloads/fixture.bin", payload.length, sha(payload)]]);
    assert.deepEqual(await readFile(path.join(workspace, "downloads", "fixture.bin")), payload);
    assert.equal((await manifestOf(workspace)).files[0].sha256, sha(payload));
    const again = await fetchDownloads({ provider, ref, session: "local", workspace });
    assert.deepEqual([again.fetched.length, again.already_fetched.length], [0, 1]);
  } finally {
    await stagehand?.close().catch(() => undefined);
    if (ref) await provider.release(ref);
    server.close();
    await rm(root, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true });
  }
});

/** A local lease's downloads folder, as the cdp provider keeps it beside the lease's profile, filled by the test. */
async function localFolder(t, tag) {
  const root = await scratch(t, "cdp-dl-dir-");
  const dir = `${path.join(root, tag)}.downloads`;
  await mkdir(dir, { recursive: true });
  return { provider: cdpProvider({ chrome: { executablePath: "x", profileRoot: root } }), ref: { id: `local:1:${tag}`, tag }, dir };
}
const STILL = "still downloading; call browser_downloads again";

test("a download Chrome is still writing is told as still downloading, never filed: its empty final name beside a .crdownload, and the .crdownload itself; the next call files it with its SHA-256", async (t) => {
  const { provider, ref, dir } = await localFolder(t, "dl-settling");
  const workspace = await scratch(t, "dl-settling-ws-");
  const payload = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256));
  // As Chrome (sandboxed, under load) leaves it for a moment at the end: the final name created empty, the bytes still in
  // the temporary file.
  await writeFile(path.join(dir, "fixture.bin"), "");
  await writeFile(path.join(dir, "Unconfirmed 33290.crdownload"), payload);
  assert.deepEqual((await provider.downloads.list(ref)).map((f) => [f.name, f.sizeBytes, f.downloading ?? false]), [["fixture.bin", 0, true], ["Unconfirmed 33290", 5000, true]]);
  const first = await fetchDownloads({ provider, ref, session: "local", workspace });
  assert.deepEqual(first.fetched, [], "nothing filed while the browser writes");
  assert.deepEqual(first.skipped, [{ name: "fixture.bin", reason: STILL }, { name: "Unconfirmed 33290", reason: STILL }], "the model is told each is still downloading");
  // A .crdownload named for the final name is the same download, listed once.
  await writeFile(path.join(dir, "fixture.bin.crdownload"), payload.subarray(0, 100));
  assert.deepEqual((await provider.downloads.list(ref)).map((f) => [f.name, f.downloading ?? false]), [["fixture.bin", true], ["Unconfirmed 33290", true]]);
  await rm(path.join(dir, "fixture.bin.crdownload"));
  // Chrome renames the temporary file over the final name.
  await rename(path.join(dir, "Unconfirmed 33290.crdownload"), path.join(dir, "fixture.bin"));
  const second = await fetchDownloads({ provider, ref, session: "local", workspace });
  assert.deepEqual(second.fetched.map((f) => [f.path, f.sizeBytes, f.sha256]), [["downloads/fixture.bin", 5000, sha(payload)]]);
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(await readFile(path.join(workspace, "downloads", "fixture.bin")), payload);
});

test("a file replaced while it is read is not filed: the call says it is still downloading, and the next call files the file that stayed", async (t) => {
  const { provider, ref, dir } = await localFolder(t, "dl-replaced");
  const workspace = await scratch(t, "dl-replaced-ws-");
  const early = Buffer.from("early bytes");
  const final = Buffer.from("the bytes that stayed, longer than the early ones");
  await writeFile(path.join(dir, "report.pdf"), early);
  let swapped = false;
  // The file is replaced once its read has opened it: the read streams the old file whole, and only a check after it can tell.
  const racing = { list: provider.downloads.list, read: async (r, name, max) => {
    const stream = await provider.downloads.read(r, name, max);
    if (!swapped) { swapped = true; await writeFile(path.join(dir, ".swap"), final); await rename(path.join(dir, ".swap"), path.join(dir, "report.pdf")); }
    return stream;
  } };
  const first = await fetchDownloads({ provider: { downloads: racing }, ref, session: "local", workspace });
  assert.deepEqual([first.fetched, first.skipped], [[], [{ name: "report.pdf", reason: STILL }]]);
  assert.deepEqual((await readdir(path.join(workspace, "downloads"))).filter((n) => n !== "manifest.json"), [], "no part of the old file is left");
  const second = await fetchDownloads({ provider: { downloads: racing }, ref, session: "local", workspace });
  assert.deepEqual(second.fetched.map((f) => [f.path, f.sizeBytes, f.sha256]), [["downloads/report.pdf", final.length, sha(final)]]);
});

// A read error's message is a provider's text; the run's secrets leave the whole message before the 200-character cut.
test("a registered value straddling the 200-character cut of a skipped file's reason leaves no fragment", async (t) => {
  const token = "run-token-0123456789";
  const workspace = await scratch(t, "dl-redact-");
  const provider = { downloads: { list: async () => [{ name: "a.pdf", sizeBytes: 3 }, { name: "b.pdf", sizeBytes: 3 }], read: async () => { throw new Error(`${"r".repeat(192)}${token} and more`); } } };
  try {
    const out = await fetchDownloads({ provider, ref: { id: "s1" }, session: "s1", workspace, redact: createRedactor(() => [token]) });
    assert.equal(out.skipped.length, 2);
    assert.doesNotMatch(JSON.stringify(out), /run-t/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
