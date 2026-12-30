// A Mode 2 run's files leave the runner cut of every value the runner's redactor holds (workspace/held-files.ts): what
// its Workspace writes to the run's Archil disk, or into the computer that mounts the folder, and what a synced folder's
// sync lands on the disk. UTF-8 text is written with each held form (as written, base64, JSON-escaped, percent-encoded)
// put as "[redacted]" and the rest as it was; a file that is not text and holds a held value is refused, named by its
// position and never by its path; a path that holds one is refused in words that do not repeat it. A run's own process writes through its
// runner's Workspace, small writes as one call and big ones in pieces the runner pulls (runner/big-writes.ts), and both
// land cut. The values are fake canaries; the disk is the Archil fake; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW, openRunWorkspace } = await import("../dist/workspace/index.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");
const { readBackOf } = await import("./fixtures/archil-readback.mjs");
const { fakeComputer } = await import("./workspace-fake-computer.mjs");
const { saveSlots } = await import("../dist/web-save.js");
const { setHeld } = await import("../dist/runner/held.js");
const { archilWhereHeld } = await import("../dist/workspace/archil-claim.js");
const { runBigWrites } = await import("../dist/runner/big-writes.js");

const CANARY = "not-a-secret-canary-scrub-1";
const CANARY_2 = "not-a-secret-canary-scrub-2/\"q+&=";
/** Each form a file must not carry. */
const FORMS = {
  raw: CANARY,
  base64: Buffer.from(CANARY).toString("base64"),
  "raw (2)": CANARY_2,
  "JSON-escaped": JSON.stringify(CANARY_2).slice(1, -1),
  "percent-encoded": encodeURIComponent(CANARY_2),
};
/** A text file holding each form, on a line of its own. */
const TEXT = [
  `raw ${CANARY} here.`,
  `base64 ${FORMS.base64} here.`,
  `json ${JSON.stringify({ held: CANARY_2 })} here.`,
  `percent https://example.invalid/?k=${FORMS["percent-encoded"]} here.`,
].join("\n");
const AGENT = "acme";
const RUN = "r1";
const ROOT = runKey(AGENT, RUN);

/** The forms of a held canary `bytes` carries. */
const heldIn = (bytes) => {
  const text = Buffer.from(bytes).toString("latin1");
  return Object.entries(FORMS).filter(([, form]) => text.includes(form)).map(([name]) => name);
};
/** Every key on the disk that holds a held canary. */
const keysHolding = (disk) => [...disk.files.keys(), ...disk.dirs].filter((key) => key.includes(CANARY));
/** The runner's redactor, holding both canaries. */
const runnerCut = () => heldRedactor(secretRedactor([CANARY, CANARY_2]));
/** A claim as archilClaim gives it, over a fake disk: no key, no call leaves the process. */
const claimOf = (disk) => ({ disk, region: "aws-us-east-1", image: undefined, secrets: new Set(), release() {} });

/** The run's Workspace on a fake disk, as the runner opens it for a claim whose redactor is `redact`. */
async function opened(redact = runnerCut()) {
  const disk = new FakeArchilDisk();
  const run = await openRunWorkspace({ mode: 2, agentId: AGENT, runId: RUN, archil: claimOf(disk), redact, log: () => {} });
  return { disk, ws: run.workspace, file: (path) => disk.files.get(`${ROOT}/${path}`) };
}

test("text the run's Workspace writes, creates or appends reaches the disk with each held form cut in place and the rest of the file as written", async () => {
  const { ws, file } = await opened();
  await ws.write("notes/string.md", TEXT);
  await ws.write("notes/bytes.md", Buffer.from(TEXT, "utf8"));
  assert.equal(await ws.writeNew("notes/new.md", TEXT), true);
  await ws.append("notes/log.md", "first line\n");
  await ws.append("notes/log.md", TEXT);
  for (const path of ["notes/string.md", "notes/bytes.md", "notes/new.md", "notes/log.md"]) {
    const bytes = file(path);
    assert.ok(bytes, `${path} is on the disk`);
    assert.deepEqual(heldIn(bytes), [], `${path} on the disk carries a held canary's forms`);
    const text = Buffer.from(bytes).toString("utf8");
    assert.match(text, /^raw \[redacted\] here\.$/m, `${path}: the raw line is cut in place`);
    assert.equal(text.split("\n").filter((line) => line.endsWith(" here.")).length, 4, `${path}: every line is kept`);
  }
  assert.ok(Buffer.from(file("notes/log.md")).toString("utf8").startsWith("first line\n"), "an append adds to what is there");
});

test("a value the claim's redactor holds later is cut from then on", async () => {
  const redact = heldRedactor(secretRedactor([CANARY]));
  const { ws, file } = await opened(redact);
  const later = "not-a-secret-canary-scrub-3";
  redact.hold([later]);
  await ws.write("late.txt", `the key ${later} here.`);
  assert.equal(Buffer.from(file("late.txt")).toString("utf8"), "the key [redacted] here.");
});

test("a file that is not UTF-8 text and holds a held value is refused, and nothing is written; one that holds none is written byte for byte", async () => {
  const { ws, file } = await opened();
  const binary = Buffer.concat([Buffer.from([0, 0xff, 0x89, 0x50]), Buffer.from(`key=${CANARY};`), randomBytes(64)]);
  await assert.rejects(ws.write("media/held.bin", binary), (error) => error.code === "REFUSED" && /^the file being written is not UTF-8 text and holds a value the runner keeps secret/.test(error.message));
  assert.equal(file("media/held.bin"), undefined, "nothing was written");
  const base64ed = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(FORMS.base64)]);
  await assert.rejects(ws.writeNew("media/b64.bin", base64ed), (error) => error.code === "REFUSED", "its base64 form is found in bytes too");
  await assert.rejects(ws.append("media/held.bin", binary), (error) => error.code === "REFUSED");
  assert.equal(file("media/b64.bin"), undefined);
  const plain = Buffer.concat([Buffer.from([0, 0xff]), randomBytes(4096)]);
  await ws.write("media/plain.bin", plain);
  assert.equal(Buffer.compare(Buffer.from(file("media/plain.bin")), plain), 0, "a file that holds no held value is written as it is");
});

test("text that still holds a held value no cut in place covers (some of its letters percent-encoded) is refused, never written whole as [redacted]", async () => {
  const { ws, file } = await opened();
  const partly = `see https://example.invalid/?key=%6E${CANARY.slice(1)} here.`;
  await assert.rejects(ws.write("notes/url.md", partly), (error) => error.code === "REFUSED" && /^the file being written holds a value the runner keeps secret in a form that can't be cut where it stands/.test(error.message) && !error.message.includes("%6E"));
  assert.equal(file("notes/url.md"), undefined, "nothing was written");
  const put = await ws.syncStore().put("synced/url.md", Buffer.from(partly));
  assert.equal(put.ok, false);
  assert.equal(put.error.code, "refused");
});

test("with a redactor that does not know its values, a file it would change is refused, never written as it cuts it whole; one it leaves alone is written", async () => {
  const { ws, file } = await opened((text) => (text.includes(CANARY) ? "[redacted]" : text));
  await assert.rejects(ws.write("notes/a.md", `raw ${CANARY} here.`), (error) => error.code === "REFUSED" && /^the file being written holds a value the runner keeps secret/.test(error.message));
  assert.equal(file("notes/a.md"), undefined);
  await ws.write("notes/b.md", "nothing held here.");
  assert.equal(Buffer.from(file("notes/b.md")).toString("utf8"), "nothing held here.");
});

test("a path that holds a held value is refused before anything is sent, in words that do not repeat it", async () => {
  const { disk, ws } = await opened();
  const calls = disk.calls.length;
  for (const [what, call] of [
    ["write", () => ws.write(`out/${CANARY}.txt`, "fine")],
    ["create", () => ws.writeNew(`out/${CANARY}/a.txt`, "fine")],
    ["append", () => ws.append(`k-${CANARY}.log`, "fine")],
    ["mkdir", () => ws.mkdir(`dirs/${CANARY}`)],
  ]) {
    await assert.rejects(call(), (error) => error.code === "REFUSED" && /the path names a value the runner keeps secret/.test(error.message) && !JSON.stringify({ message: error.message, path: error.path, words: error.words }).includes(CANARY), what);
  }
  assert.equal(disk.calls.length, calls, "the disk was asked nothing");
  assert.deepEqual(keysHolding(disk), []);
});

test("what a synced folder's sync lands on the disk is cut the same way: text cut, a file that is not text and holds a value refused, a path or link that holds one refused", async () => {
  const { disk, ws, file } = await opened();
  const store = ws.syncStore();
  assert.deepEqual(await store.put("synced/notes.md", Buffer.from(TEXT, "utf8")), { ok: true, value: undefined });
  assert.deepEqual(heldIn(file("synced/notes.md")), [], "the synced text carries a held canary's forms");
  assert.match(Buffer.from(file("synced/notes.md")).toString("utf8"), /^raw \[redacted\] here\.$/m);
  const binary = await store.put("synced/held.bin", Buffer.concat([Buffer.from([0]), Buffer.from(CANARY)]));
  assert.equal(binary.ok, false);
  assert.equal(binary.error.code, "refused");
  assert.match(binary.error.message, /^the file being written is not UTF-8 text and holds a value the runner keeps secret/);
  assert.equal(file("synced/held.bin"), undefined);
  for (const answer of [await store.put(`synced/${CANARY}.md`, Buffer.from("fine")), await store.mkdir(`synced/${CANARY}`), await store.meta({ modes: {}, links: { "synced/link": `../${CANARY}` } })]) {
    assert.equal(answer.ok, false);
    assert.equal(answer.error.code, "refused");
    assert.ok(!answer.error.message.includes(CANARY), answer.error.message);
  }
  assert.deepEqual(keysHolding(disk), []);
});

test("a file the sync streams in pieces (too large to hand whole) is checked as it streams through the store's own pieces: a held value in a piece or across two is refused and nothing lands; one that holds none lands as sent", async () => {
  const { disk, ws, file } = await opened();
  const store = ws.syncStore();
  assert.equal(typeof store.putStream, "function", "the store's own pieces are kept, so a large file is never held whole");
  const pieces = (parts) => (async function* () { for (const part of parts) yield Buffer.from(part); })();
  const sizeOf = (parts) => parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
  const filler = "a line of plain words\n".repeat(200);
  for (const [name, parts] of Object.entries({
    "in a piece": [filler, `x ${CANARY} y\n`, filler],
    "across two pieces": [`${filler}${CANARY.slice(0, 12)}`, `${CANARY.slice(12)}\n${filler}`],
    "its base64": [filler, `b64 ${FORMS.base64}\n`],
  })) {
    const got = await store.putStream("synced/big.log", sizeOf(parts), pieces(parts));
    assert.equal(got.ok, false, `${name}: landed`);
    assert.equal(got.error.code, "refused", name);
    assert.match(got.error.message, /^the file being written is too large to cut where it stands and holds a value the runner keeps secret/, name);
    assert.equal(file("synced/big.log"), undefined, `${name}: nothing landed`);
  }
  const path = await store.putStream(`synced/${CANARY}.log`, 4, pieces(["fine"]));
  assert.equal(path.ok, false);
  assert.ok(!path.error.message.includes(CANARY), path.error.message);
  const clean = [filler, "the last line\n", filler];
  assert.deepEqual(await store.putStream("synced/clean.log", sizeOf(clean), pieces(clean)), { ok: true, value: undefined });
  assert.equal(Buffer.from(file("synced/clean.log")).toString("utf8"), clean.join(""));
  assert.deepEqual(keysHolding(disk), []);
});

test("writes to one file started together run one at a time: a held value split between two appends, or a write and an append, started at once never lands whole", async () => {
  const { ws, file } = await opened();
  const appends = await Promise.allSettled([ws.append("c/race.txt", CANARY.slice(0, 14)), ws.append("c/race.txt", CANARY.slice(14))]);
  assert.deepEqual(appends.map((one) => one.status), ["fulfilled", "rejected"], "the second append reads the first's bytes");
  assert.equal(appends[1].reason.code, "REFUSED");
  const pair = await Promise.allSettled([ws.write("c/pair.txt", `x ${CANARY.slice(0, 10)}`), ws.append("c/pair.txt", `${CANARY.slice(10)} y`)]);
  assert.deepEqual(pair.map((one) => one.status), ["fulfilled", "rejected"], "the append reads the write's bytes");
  for (const path of ["c/race.txt", "c/pair.txt"]) assert.ok(!Buffer.from(file(path) ?? []).toString("latin1").includes(CANARY), `${path} holds the value`);
  // A refused call lets the next one run; other files are not held up.
  await ws.append("c/race.txt", " more\n");
  await Promise.all([ws.append("c/a.txt", "a\n"), ws.append("c/b.txt", "b\n")]);
  assert.equal(Buffer.from(file("c/race.txt")).toString("utf8"), `${CANARY.slice(0, 14)} more\n`);
});

test("a Mode 2 Workspace opened with no redactor is refused in words", async () => {
  await assert.rejects(openRunWorkspace({ mode: 2, agentId: AGENT, runId: RUN, archil: claimOf(new FakeArchilDisk()), log: () => {} }), /opened with its claim's redactor/);
});

const SEAL = randomBytes(32);
const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const FRAME = 1024 * 1024;
const PIECE = FRAME / 4;
const EPOCH = 1;

/** A Mode 2 run's own process over a channel to its runner, wired as the runner wires it (heldFor with the runner's
 *  redactor, runChannel with the run's big writes): `ws` is the run's folder as the process opens it, its runner's
 *  Workspace by handle; `attach()` attaches it to a fake computer over the local folder `scratch`. */
async function heldRun(t) {
  const { store } = await storeOn(t);
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, AGENT, { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const deps = { store, sealKey: SEAL, env: {}, data: "/nonexistent-data", makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  const reads = { claim: { runId: RUN, epoch: EPOCH }, run: { agentId: AGENT, revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: {} }, claimed: {} };
  const bigs = runBigWrites({ gate: saveSlots(4), piece: PIECE });
  const side = host.heldFor(deps, reads, runnerCut(), () => {}, bigs);
  const [runnerEnd, childEnd] = duplexPair();
  const runner = host.runChannel(runnerEnd, () => {}, saveSlots(4), { bigs, maxFrame: FRAME });
  runner.expose("held", (method, args) => side.held[method](...args));
  const child = new Channel(childEnd, { maxFrame: FRAME });
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "held-files-"));
  t.after(async () => { setHeld(undefined); child.close(); runner.close(); await side.release(); rmSync(scratch, { recursive: true, force: true }); });
  setHeld(child.remote("held"));
  const claim = await archilWhereHeld({ signal: new AbortController().signal });
  // The run's own process holds no secret: it opens its Workspace with a redactor that holds none, and its runner cuts.
  const ws = (await openRunWorkspace({ mode: 2, agentId: AGENT, runId: RUN, archil: claim, redact: heldRedactor(secretRedactor([])), log: () => {} })).workspace;
  const computer = fakeComputer(scratch);
  return {
    disk, ws, scratch,
    async attach() {
      // The run's own process never holds the mount credential (run-workspace.ts mountRefused): the computer reads back the
      // run's folder on the disk as its runner mounted it.
      const attachable = { id: "c1", client: computer.client, readBack: async () => ({ ok: true, value: readBackOf({ kind: "archil", disk: disk.id, region: DISK.region, folder: ROOT }, EPOCH) }) };
      const attached = await ws.attach(attachable, { readBackOf: (spec, epoch) => readBackOf(spec, epoch), epoch: EPOCH });
      disk.delegate(ROOT);
      return attached;
    },
  };
}

/** Text of more than `size` bytes, each line holding the held forms. */
const bigText = (size) => `${TEXT}\n`.repeat(Math.ceil(size / (TEXT.length + 1)));

test("in a run's own process, a write as one call and a write past the channel's frame pulled in pieces both land on the disk cut by its runner", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  await run.ws.write("small.md", TEXT);
  await run.ws.write("big.md", bigText(3 * FRAME));
  assert.equal(await run.ws.writeNew("big-new.md", Buffer.from(bigText(2 * FRAME))), true);
  for (const path of ["small.md", "big.md", "big-new.md"]) {
    const bytes = run.disk.files.get(`${ROOT}/${path}`);
    assert.ok(bytes, `${path} is on the disk`);
    assert.deepEqual(heldIn(bytes), [], `${path} on the disk carries a held canary's forms`);
    assert.match(Buffer.from(bytes).toString("utf8"), /^raw \[redacted\] here\.$/m);
  }
  await assert.rejects(run.ws.write("held.bin", Buffer.concat([Buffer.from([0]), Buffer.from(CANARY), randomBytes(2 * FRAME)])), /is not UTF-8 text and holds a value the runner keeps secret/);
  assert.equal(run.disk.files.get(`${ROOT}/held.bin`), undefined);
});

test("in a run's own process, an append through the attached computer is read joined to the bytes its folder was sent before the attach: a value it completes is refused", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  await run.ws.write("work/split.md", `head ${CANARY.slice(0, 14)}`);
  const attached = await run.attach();
  await assert.rejects(attached.append("work/split.md", CANARY.slice(14)), (error) => error.code === "REFUSED" && !error.message.includes(CANARY.slice(14)));
});

test("in a run's own process, what it writes through the computer that mounts its folder lands in the computer cut by its runner, big writes too", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  await attached.write("work/small.md", TEXT);
  await attached.write("work/big.md", bigText(2 * FRAME));
  for (const path of ["work/small.md", "work/big.md"]) {
    const bytes = readFileSync(join(run.scratch, path));
    assert.deepEqual(heldIn(bytes), [], `${path} in the computer carries a held canary's forms`);
    assert.match(bytes.toString("utf8"), /^raw \[redacted\] here\.$/m);
  }
  await assert.rejects(attached.write(`work/${CANARY}.md`, "fine"), /the path names a value the runner keeps secret/);
});

test("a file that is not UTF-8 text is refused when it holds a non-ASCII held value as its raw bytes, its base64, its hex or percent-encoded", async () => {
  const WIDE = "pässwörd-not-a-secret-canary-scrub-9";
  const { ws, file } = await opened(heldRedactor(secretRedactor([WIDE])));
  const utf8 = Buffer.from(WIDE, "utf8");
  const forms = { raw: utf8, base64: Buffer.from(utf8.toString("base64")), hex: Buffer.from(utf8.toString("hex")), "percent-encoded": Buffer.from(encodeURIComponent(WIDE)) };
  const passed = [];
  for (const [name, form] of Object.entries(forms)) {
    const bytes = Buffer.concat([Buffer.from([0, 0xff, 0x89]), form, randomBytes(32)]);
    try {
      await ws.write(`media/${name}.bin`, bytes);
      passed.push(name);
    } catch (error) {
      assert.equal(error.code, "REFUSED", `${name}: ${error.message}`);
      assert.equal(file(`media/${name}.bin`), undefined, `${name}: nothing was written`);
    }
  }
  assert.deepEqual(passed, [], "binary files written with a held value's form in them");
});

test("a long file that holds a percent escape is read whole, not refused: text past a request's read budget is cut in place, and binary bytes that hold no value are written as they are", async () => {
  const { ws, file } = await opened();
  // Over a megabyte, with one escape: its percent decoding alone is as long as the file.
  const filler = "a line of plain words, nothing held in it\n".repeat(30_000);
  await ws.write("long/report.md", `${filler}see https://example.invalid/a%20b\nraw ${CANARY} here.\n${filler}`);
  const text = Buffer.from(file("long/report.md")).toString("utf8");
  assert.ok(text.includes("raw [redacted] here.") && text.includes("a%20b"), "cut in place, the escape kept");
  assert.ok(!text.includes(CANARY));
  const binary = Buffer.concat([Buffer.from([0, 0xff]), randomBytes(1_200_000), Buffer.from("%41"), randomBytes(1024)]);
  await ws.write("long/blob.bin", binary);
  assert.ok(Buffer.from(file("long/blob.bin")).equals(binary), "written byte for byte");
});

test("a file that is not UTF-8 text is refused when it holds a short held value partly percent-encoded between unprintable bytes inside base64, a small file or one past a request's read budget", async () => {
  // A held value of 8 characters: every run of it read from decoded binary bytes is shorter than 16.
  const short = "fake-tk1";
  const redact = heldRedactor(secretRedactor([]));
  redact.hold([short]);
  const { ws, file } = await opened(redact);
  const written = [];
  for (const words of [4, 40_000]) {
    const inner = Buffer.concat([Buffer.from(`x${"plain words of a long text. ".repeat(words)}`), Buffer.from([0xff]), Buffer.from(`%66${short.slice(1)}`), Buffer.from([0xff])]);
    const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(inner.toString("base64"))]);
    try {
      await ws.write(`media/short-${words}.bin`, bytes);
      written.push(words);
    } catch (error) {
      assert.equal(error.code, "REFUSED", error.message);
    }
  }
  assert.deepEqual(written, [], "binary files written with a short held value in them");
  assert.equal(file("media/short-4.bin"), undefined);
  const clean = Buffer.concat([Buffer.from([0]), Buffer.from(Buffer.concat([Buffer.from("plain words"), Buffer.from([0xff]), Buffer.from("%66ake-ok1"), Buffer.from([0xff])]).toString("base64"))]);
  await ws.write("media/short-clean.bin", clean);
  assert.ok(Buffer.from(file("media/short-clean.bin")).equals(clean), "one that holds no held value is written as it is");
});

test("a file that is not UTF-8 text whose decodings, nested again and again, come to more than the redactor reads for its length is refused: nothing is written", async () => {
  const { ws, file } = await opened();
  // An escape's "%" escaped as "%25" thousands of times over: each decoding peels one level, so they come to far more
  // than the file's length, and whether the last holds a value is never read.
  const bytes = Buffer.concat([Buffer.from([0xff, 0]), Buffer.from(`k=%${"25".repeat(6_000)}41`)]);
  await assert.rejects(ws.write("media/nested.bin", bytes), (error) => error.code === "REFUSED" && /^the file being written is not UTF-8 text and holds a value the runner keeps secret/.test(error.message));
  assert.equal(file("media/nested.bin"), undefined, "nothing was written");
});

test("a file that is not UTF-8 text is refused when it holds a held value as UTF-16 (little- or big-endian), partly percent-encoded, or percent-encoded twice", async () => {
  const { ws, file } = await opened();
  const be = Buffer.from(CANARY, "utf16le").swap16();
  const forms = {
    "UTF-16LE": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`key=${CANARY}`, "utf16le")]),
    "UTF-16BE": Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("key=", "utf16le").swap16(), be]),
    "partly percent-encoded": Buffer.from(`url=https://example.invalid/?k=%6E${CANARY.slice(1)}`),
    "percent-encoded twice": Buffer.from(`url=https://example.invalid/?k=%256E${CANARY.slice(1)}`),
  };
  const passed = [];
  for (const [name, form] of Object.entries(forms)) {
    const bytes = Buffer.concat([Buffer.from([0, 0x89]), form, Buffer.from([0, 1, 2, 3])]);
    try {
      await ws.write(`media/${name.replaceAll(" ", "-")}.bin`, bytes);
      passed.push(name);
    } catch (error) {
      assert.equal(error.code, "REFUSED", `${name}: ${error.message}`);
    }
  }
  assert.deepEqual(passed, [], "binary files written with a held value in them");
  assert.deepEqual([...Object.keys(forms)].filter((name) => file(`media/${name.replaceAll(" ", "-")}.bin`) !== undefined), []);
  const clean = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("plain words, nothing held", "utf16le")]);
  await ws.write("media/clean-utf16.txt", clean);
  assert.equal(Buffer.compare(Buffer.from(file("media/clean-utf16.txt")), clean), 0, "a UTF-16 file that holds nothing is written as it is");
});

test("a refused file is named by position, never by its path: the words carry no part of it", async () => {
  const { ws } = await opened();
  const binary = Buffer.concat([Buffer.from([0]), Buffer.from(CANARY)]);
  const partly = `see https://example.invalid/?key=%6E${CANARY.slice(1)} here.`;
  for (const [path, data] of [["media/report-q3.bin", binary], ["notes/report-q3.md", partly]]) {
    await assert.rejects(ws.write(path, data), (error) => error.code === "REFUSED" && /^the file being written /.test(error.message) && !error.message.includes("report-q3") && !JSON.stringify(error).includes("report-q3"));
  }
  const put = await ws.syncStore().put("synced/report-q3.bin", binary);
  assert.equal(put.ok, false);
  assert.ok(!put.error.message.includes("report-q3"), put.error.message);
});

test("an append to a file whose last bytes this Workspace no longer keeps (more than a thousand files written since) reads them from the file: a value it completes is refused", async () => {
  const { ws, file } = await opened();
  await ws.write("old/split.txt", `head ${CANARY.slice(0, 14)}`);
  for (let at = 0; at < 1100; at++) await ws.write(`many/${at}.txt`, "plain");
  await assert.rejects(ws.append("old/split.txt", `${CANARY.slice(14)} end`), (error) => error.code === "REFUSED" && !error.message.includes(CANARY.slice(14)));
  assert.ok(!Buffer.from(file("old/split.txt")).toString("latin1").includes(CANARY));
  // A file this Workspace never wrote (written before it was opened) is read the same way.
  const again = await opened();
  await again.ws.write("before/split.txt", `head ${CANARY.slice(0, 14)}`);
  const reopened = (await openRunWorkspace({ mode: 2, agentId: AGENT, runId: RUN, archil: claimOf(again.disk), redact: runnerCut(), log: () => {} })).workspace;
  await assert.rejects(reopened.append("before/split.txt", CANARY.slice(14)), (error) => error.code === "REFUSED");
  await reopened.append("before/split.txt", " and plain words");
  assert.match(Buffer.from(again.file("before/split.txt")).toString("utf8"), / and plain words$/);
});

test("a file that is not UTF-8 text is refused when its base64 decodes to a held value JSON-escaped (one that holds a quote)", async () => {
  const { ws, file } = await opened(heldRedactor(secretRedactor([CANARY_2])));
  const json = Buffer.from(JSON.stringify({ password: CANARY_2 }), "utf8").toString("base64");
  await assert.rejects(ws.write("media/json.bin", Buffer.concat([Buffer.from([0]), Buffer.from(json)])), (error) => error.code === "REFUSED");
  assert.equal(file("media/json.bin"), undefined);
});

test("a value split across appends to one file, or across a write and the append after it, is refused at the append that completes it, and the file never holds it", async () => {
  const { ws, file } = await opened();
  await ws.write("s/two.txt", "head\n");
  await ws.append("s/two.txt", CANARY.slice(0, 14));
  await assert.rejects(ws.append("s/two.txt", CANARY.slice(14)), (error) => error.code === "REFUSED" && !error.message.includes(CANARY.slice(14)));
  let refused = 0;
  for (const char of CANARY) await ws.append("s/each.txt", char).catch((error) => { assert.equal(error.code, "REFUSED"); refused += 1; });
  assert.ok(refused > 0, "a one-character append completed the value and was refused");
  await ws.write("s/after-write.txt", `start ${CANARY.slice(0, 10)}`);
  await assert.rejects(ws.append("s/after-write.txt", `${CANARY.slice(10)} end`), (error) => error.code === "REFUSED");
  const binary = Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(CANARY.slice(0, 12))]);
  await ws.write("s/two.bin", binary);
  await assert.rejects(ws.append("s/two.bin", Buffer.concat([Buffer.from(CANARY.slice(12)), Buffer.from([0])])), (error) => error.code === "REFUSED");
  for (const path of ["s/two.txt", "s/each.txt", "s/after-write.txt", "s/two.bin"]) assert.ok(!Buffer.from(file(path)).toString("latin1").includes(CANARY), `${path} holds the value`);
  // Appends that join to no value are written as they come; another file's tail is its own.
  await ws.append("s/other.txt", CANARY.slice(0, 14));
  await ws.append("s/log.txt", "line one\n");
  await ws.append("s/log.txt", "line two\n");
  assert.equal(Buffer.from(file("s/log.txt")).toString("utf8"), "line one\nline two\n");
  // A file written anew, or removed, starts over: an append is read joined to what is in it now, not to what was.
  await ws.write("s/rewritten.txt", CANARY.slice(0, 14));
  await ws.write("s/rewritten.txt", "");
  await ws.append("s/rewritten.txt", CANARY.slice(14));
  assert.equal(Buffer.from(file("s/rewritten.txt")).toString("utf8"), CANARY.slice(14));
  await ws.write("s/gone.txt", CANARY.slice(0, 14));
  await ws.remove("s/gone.txt");
  await ws.append("s/gone.txt", CANARY.slice(14));
  assert.equal(Buffer.from(file("s/gone.txt")).toString("utf8"), CANARY.slice(14));
});
// Played once more on this commit.
