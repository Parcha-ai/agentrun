// A Mode 2 run's files leave the runner cut of every value the runner's redactor holds (workspace/held-files.ts): what
// its Workspace writes to the run's Archil disk, or into the computer that mounts the folder, and what a synced folder's
// sync lands on the disk. UTF-8 text is written with each held form (as written, base64, JSON-escaped, percent-encoded)
// put as "[redacted]" and the rest as it was; a file that is not text and holds a held value is refused in words naming
// the file; a path that holds one is refused in words that do not repeat it. A run's own process writes through its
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

test("a file that is not UTF-8 text and holds a held value is refused in words naming it, and nothing is written; one that holds none is written byte for byte", async () => {
  const { ws, file } = await opened();
  const binary = Buffer.concat([Buffer.from([0, 0xff, 0x89, 0x50]), Buffer.from(`key=${CANARY};`), randomBytes(64)]);
  await assert.rejects(ws.write("media/held.bin", binary), (error) => error.code === "REFUSED" && /"media\/held\.bin" is not UTF-8 text and holds a value the runner keeps secret/.test(error.message));
  assert.equal(file("media/held.bin"), undefined, "nothing was written");
  const base64ed = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(FORMS.base64)]);
  await assert.rejects(ws.writeNew("media/b64.bin", base64ed), (error) => error.code === "REFUSED", "its base64 form is found in bytes too");
  await assert.rejects(ws.append("media/held.bin", binary), (error) => error.code === "REFUSED");
  assert.equal(file("media/b64.bin"), undefined);
  const plain = Buffer.concat([Buffer.from([0, 0xff]), randomBytes(4096)]);
  await ws.write("media/plain.bin", plain);
  assert.equal(Buffer.compare(Buffer.from(file("media/plain.bin")), plain), 0, "a file that holds no held value is written as it is");
});

test("text that still holds a held value no cut in place covers (some of its letters percent-encoded) is refused in words naming the file, never written whole as [redacted]", async () => {
  const { ws, file } = await opened();
  const partly = `see https://example.invalid/?key=%6E${CANARY.slice(1)} here.`;
  await assert.rejects(ws.write("notes/url.md", partly), (error) => error.code === "REFUSED" && /"notes\/url\.md" holds a value the runner keeps secret in a form that can't be cut where it stands/.test(error.message) && !error.message.includes("%6E"));
  assert.equal(file("notes/url.md"), undefined, "nothing was written");
  const put = await ws.syncStore().put("synced/url.md", Buffer.from(partly));
  assert.equal(put.ok, false);
  assert.equal(put.error.code, "refused");
});

test("with a redactor that does not know its values, a file it would change is refused, never written as it cuts it whole; one it leaves alone is written", async () => {
  const { ws, file } = await opened((text) => (text.includes(CANARY) ? "[redacted]" : text));
  await assert.rejects(ws.write("notes/a.md", `raw ${CANARY} here.`), (error) => error.code === "REFUSED" && /"notes\/a\.md" holds a value the runner keeps secret/.test(error.message));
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
  assert.match(binary.error.message, /"synced\/held\.bin" is not UTF-8 text and holds a value the runner keeps secret/);
  assert.equal(file("synced/held.bin"), undefined);
  for (const answer of [await store.put(`synced/${CANARY}.md`, Buffer.from("fine")), await store.mkdir(`synced/${CANARY}`), await store.meta({ modes: {}, links: { "synced/link": `../${CANARY}` } })]) {
    assert.equal(answer.ok, false);
    assert.equal(answer.error.code, "refused");
    assert.ok(!answer.error.message.includes(CANARY), answer.error.message);
  }
  assert.deepEqual(keysHolding(disk), []);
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
      const attachable = { id: "c1", client: computer.client, readBack: async () => ({ ok: true, value: readBackOf(await ws.mountSpec(), EPOCH) }) };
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
