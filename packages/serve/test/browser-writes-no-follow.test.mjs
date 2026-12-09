// Every file the browser reads or writes in a run's work/ goes through the run's filed Workspace (tools.ts evidenceIn,
// uploadsFrom, downloadsInto over runHands' `filed`): in Mode 1 that is the run's folder on this machine (workspace/
// local.ts), which a sandbox place's Docker box binds at /workspace, so a command in the box can turn any folder of it
// into a link, before a write or while one runs. The Workspace walks each path from the folder's held handle one folder
// at a time with O_NOFOLLOW and opens the last part with O_NOFOLLOW, so a link anywhere on the way is refused (ESCAPE)
// and nothing is read or written outside the folder. Each test here stands in for the box: it replaces the target folder
// (or a folder above it, or the file itself) with a link to a folder outside the run's, before the call or in a loop
// while calls run, and checks the call is refused and the outside folder is untouched. browser_downloads has its own
// suite (browser-downloads-no-follow.test.mjs); one case here runs it over the same `filed` shape as the others.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchDownloads } from "@parcha/pi-browser";
import { downloadsInto, evidenceIn, uploadsFrom } from "../dist/tools.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { agentsShut } from "../dist/workspace/run-tools.js";
import { boxLoop } from "./fixtures/box-loop.mjs";

/** A run's folder `work` and a folder beside it the box's links point at (`outside`, holding one file a read could leak). */
async function rig(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "browser-no-follow-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const work = join(top, "work");
  const outside = join(top, "outside");
  await mkdir(work);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "the server's own file");
  return { work, outside, filed: agentsShut(localWorkspace(work)) };
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const read = (n) => ({ tool: "browser_read", facts: { sha256: `sha-${n}` }, body: `page ${n}` });
const shot = (n) => ({ tool: "screenshot", facts: { sha256: `sha-${n}` }, body: PNG, ext: "png" });
const mime = () => "application/octet-stream";

/** Files in `dir`, recursively, by path relative to it. */
const filesIn = async (dir) => (await readdir(dir, { recursive: true })).sort();

/** A box loop that, until stopped, turns folder `name` of `work` into a link to `outside` and back, as fast as it can. */
function flipping(work, name, outside) {
  const script = 'w=$1; n=$2; o=$3; while :; do rm -rf "$w/$n"; ln -s "$o" "$w/$n"; rm -f "$w/$n"; mkdir -p "$w/$n"; done';
  return boxLoop(script, ["flip", work, name, outside]);
}

test("evidence: an evidence/ that is a link out is never written through, and the read and the capture are refused", async (t) => {
  const { work, outside, filed } = await rig(t);
  await symlink(outside, join(work, "evidence"));
  await assert.rejects(evidenceIn(filed).file("run", read(1)), (error) => error.code === "ESCAPE", "a page read is refused");
  await assert.rejects(evidenceIn(filed).file("run", shot(2)), (error) => error.code === "ESCAPE", "a capture is refused");
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("evidence: a refusal while evidence/ is a link out is not kept: once the box removes the link, the same run's next read is filed", async (t) => {
  const { work, outside, filed } = await rig(t);
  const sink = evidenceIn(filed);
  await symlink(outside, join(work, "evidence"));
  await assert.rejects(sink.file("run", read(1)), (error) => error.code === "ESCAPE", "refused while it is a link");
  await rm(join(work, "evidence"));
  const filedAt = await sink.file("run", read(2));
  assert.equal(filedAt.path, "evidence/0001-browser_read.md");
  assert.deepEqual(await filesIn(join(work, "evidence")), ["0001-browser_read.md"]);
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("evidence: a link at the name a capture would take is stepped past, never written through", async (t) => {
  const { work, outside, filed } = await rig(t);
  await mkdir(join(work, "evidence"));
  await symlink(join(outside, "planted.json"), join(work, "evidence", "0001-screenshot.json"));
  const filedAt = await evidenceIn(filed).file("run", shot(1));
  assert.notEqual(filedAt.path, "evidence/0001-screenshot.json", "the linked name is not taken");
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("evidence: a box that keeps turning evidence/ into a link out while reads are filed lands nothing outside", { timeout: 60_000 }, async (t) => {
  const { work, outside, filed } = await rig(t);
  await mkdir(join(work, "evidence"));
  const { stop } = flipping(work, "evidence", outside);
  t.after(stop);
  for (let n = 1; n <= 200; n++) await evidenceIn(filed).file("run", n % 2 ? read(n) : shot(n)).catch(() => undefined);
  stop();
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("screenshot save_as: a folder of the path that is a link out is refused in words, and nothing is written there", async (t) => {
  const { work, outside, filed } = await rig(t);
  const files = uploadsFrom(filed, 1024, mime);
  await symlink(outside, join(work, "shots"));
  assert.deepEqual(await files.write("shots/page.png", PNG), { refused: "shots/page.png resolves outside the workspace, or a link is on the way to it" });
  await mkdir(join(work, "deep"));
  await symlink(outside, join(work, "deep", "er"));
  assert.deepEqual(await files.write("deep/er/page.png", PNG), { refused: "deep/er/page.png resolves outside the workspace, or a link is on the way to it" });
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("screenshot save_as: a name that is already a link out is refused, and the file it names is not written through", async (t) => {
  const { work, outside, filed } = await rig(t);
  const files = uploadsFrom(filed, 1024, mime);
  await symlink(join(outside, "secret.txt"), join(work, "page.png"));
  const out = await files.write("page.png", PNG);
  assert.deepEqual(out, { refused: "page.png resolves outside the workspace, or a link is on the way to it" });
  assert.deepEqual(await filesIn(outside), ["secret.txt"]);
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "the server's own file", "the file the link names is unchanged");
});

test("screenshot save_as: a box that keeps turning the folder into a link out while captures are saved lands nothing outside", { timeout: 60_000 }, async (t) => {
  const { work, outside, filed } = await rig(t);
  const files = uploadsFrom(filed, 1024, mime);
  await mkdir(join(work, "shots"));
  const { stop } = flipping(work, "shots", outside);
  t.after(stop);
  for (let n = 1; n <= 200; n++) await files.write(`shots/page-${n}.png`, PNG);
  stop();
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});

test("browser_upload: a file reached through a link (at its folder or at its own name) is refused, and none of its bytes are read", async (t) => {
  const { work, outside, filed } = await rig(t);
  const files = uploadsFrom(filed, 1024, mime);
  await symlink(outside, join(work, "in"));
  assert.deepEqual(await files.resolve("in/secret.txt"), { refused: "in/secret.txt resolves outside the workspace" });
  await symlink(join(outside, "secret.txt"), join(work, "form.txt"));
  // A link at the name itself is no regular file: refused before any read.
  assert.deepEqual(await files.resolve("form.txt"), { refused: "form.txt is not a regular file" });
  // Its own file, through no link, is chosen: the refusals above are the links', not the reads'.
  await writeFile(join(work, "own.txt"), "mine");
  const own = await files.resolve("own.txt");
  assert.equal(Buffer.from(own.bytes).toString(), "mine");
});

test("browser_upload: a box that keeps swapping the folder for a link out while files are chosen never hands over the outside file", { timeout: 60_000 }, async (t) => {
  const { work, outside, filed } = await rig(t);
  const files = uploadsFrom(filed, 1024, mime);
  await mkdir(join(work, "in"));
  // The run's own file of the same name, so a pick inside the folder answers its bytes, never the server's. It is put in
  // place whole (written beside, then renamed in), so a pick never meets it half-written.
  const script = 'w=$1; o=$2; while :; do rm -rf "$w/in"; ln -s "$o" "$w/in"; rm -f "$w/in"; mkdir -p "$w/in"; printf mine > "$w/.mine"; mv "$w/.mine" "$w/in/secret.txt"; done';
  const { stop } = boxLoop(script, ["flip", work, outside]);
  t.after(stop);
  const handed = [];
  for (let n = 1; n <= 300; n++) {
    const out = await files.resolve("in/secret.txt");
    if (out.bytes) handed.push(Buffer.from(out.bytes).toString());
  }
  stop();
  assert.ok(handed.every((text) => text === "mine"), `only the run's own file is ever handed over: ${JSON.stringify([...new Set(handed)])}`);
});

test("browser_downloads over the run's filed Workspace: a downloads/ that is a link out is refused before any write", async (t) => {
  const { work, outside, filed } = await rig(t);
  await symlink(outside, join(work, "downloads"));
  const ref = { id: "sess_1", tag: "ar-dl-1-1" };
  const provider = { downloads: { list: async () => [{ name: "report.pdf", sizeBytes: 3, modifiedAt: "2026-12-01T00:00:00.000Z" }], read: async () => (async function* () { yield Buffer.from("pdf"); })() } };
  await assert.rejects(fetchDownloads({ provider, ref, session: ref.id, workspace: downloadsInto(filed) }), /"downloads" is a symbolic link, and a workspace follows none/);
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
  // Turned into a link after the folder was made, mid-call: each file is refused.
  await rm(join(work, "downloads"));
  await mkdir(join(work, "downloads"));
  const swapping = { downloads: { ...provider.downloads, list: async () => {
    await rename(join(work, "downloads"), join(work, "dl-old"));
    await symlink(outside, join(work, "downloads"));
    return provider.downloads.list();
  } } };
  const out = await fetchDownloads({ provider: swapping, ref, session: ref.id, workspace: downloadsInto(filed) });
  assert.deepEqual(out.fetched, []);
  assert.deepEqual(await filesIn(outside), ["secret.txt"], "nothing landed outside the run's folder");
});
