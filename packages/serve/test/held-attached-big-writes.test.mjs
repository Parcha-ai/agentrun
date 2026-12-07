// A Mode 2 run whose computer mounts the run's folder writes through that computer (the attached Workspace), since the
// mount holds the disk's write delegation. In a run's own process the attach is its runner's: the attached Workspace
// comes back over the run's channel as a handle, and a write through it is one call of the channel, one frame. A file
// bigger than a frame (web_save's download: a sanctions list past it) crosses in pieces the runner pulls and writes once,
// on the attached Workspace, as it does on the run's folder with no computer (runner/big-writes.ts). What a frame
// carries is the V8 serialization of the call, so a file's bytes cross as they are, never base64: one whose base64 is
// past the frame but whose bytes are not is still one call. web_save's guard (the public-host check, at every redirect)
// stays on this side, and the computer is handed bytes alone. And, in a run built by the spec, web_save's path on the
// routed Workspace stays in the run's folder: "..", an absolute path and a link out of the folder are refused.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
/** A redactor that holds no value: what the Mode 2 Workspace writes goes as it is (held-files.ts). */
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

const host = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { heldRedactor, keepText, secretRedactor } = await import("../dist/runner/redact.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");
const { readBackOf } = await import("./fixtures/archil-readback.mjs");
const { fakeComputer } = await import("./workspace-fake-computer.mjs");
const { saveSlots, webSave } = await import("../dist/web-save.js");
const { setHeld } = await import("../dist/runner/held.js");
const { archilWhereHeld } = await import("../dist/workspace/archil-claim.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");
const { runBigWrites } = await import("../dist/runner/big-writes.js");

const SEAL = randomBytes(32);
const AGENT = "agent-own";
const RUN = "run-own";
const ROOT = runKey(AGENT, RUN);
const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** The run's channel's frame here: 1 MiB, the runner's pieces a quarter of it. */
const FRAME = 1024 * 1024;
const PIECE = FRAME / 4;
const EPOCH = 1;

/** A CSV of exactly `size` bytes. */
const csvOf = (size) => {
  const row = "ACME LTD,SDGT,GB\n";
  const text = `name,program,country\n${row.repeat(Math.ceil(size / row.length))}`;
  return Buffer.from(text.slice(0, size - 1) + "\n", "utf8");
};

/** The public-host guard's resolver and fetch, faked: every name is public; `answers` maps a URL to its Response. */
const netOf = (answers) => ({
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => {
    const answer = answers[String(url)];
    if (!answer) throw new TypeError(`fetch failed: no answer for ${url}`);
    return answer();
  },
});

/**
 * A Mode 2 run's own process over a channel of FRAME-byte frames to its runner, wired as the runner wires it (heldFor's
 * answers as "held", runChannel with the run's big writes): `ws` is the run's folder as the process opens it, its
 * runner's Workspace on the Archil fake `disk` by handle. `attach()` attaches it to a computer of the process's (the fake
 * computer over the local folder `scratch`, its /workspace), with the mount check under EPOCH, then the computer's mount
 * takes the disk's write delegation for the run's folder, as a FUSE mount's does.
 */
async function heldRun(t, redact = heldRedactor(keepText)) {
  const { store } = await storeOn(t);
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, AGENT, { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  const deps = { store, sealKey: SEAL, env: {}, data: "/nonexistent-data", makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  const reads = { claim: { runId: RUN, epoch: EPOCH }, run: { agentId: AGENT, revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: {} }, claimed: {} };
  // The runner's gate for pieced writes, its takes counted: a write the runner pulls in pieces takes it once, a write
  // that crosses as one call never.
  const slots = saveSlots(4);
  let pieced = 0;
  const gate = { get size() { return slots.size; }, get busy() { return slots.busy; }, get waiting() { return slots.waiting; }, take: (signal) => { pieced += 1; return slots.take(signal); } };
  const bigs = runBigWrites({ gate, piece: PIECE });
  // The runner's redactor knows its values, as a runner's always does: the claim holds the Archil keys it opens and mints.
  const side = host.heldFor(deps, reads, redact, () => {}, bigs);
  const [runnerEnd, childEnd] = duplexPair();
  const runner = host.runChannel(runnerEnd, () => {}, saveSlots(4), { bigs, maxFrame: FRAME });
  runner.expose("held", (method, args) => side.held[method](...args));
  const child = new Channel(childEnd, { maxFrame: FRAME });
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "held-attached-"));
  t.after(async () => { setHeld(undefined); child.close(); runner.close(); await side.release(); rmSync(scratch, { recursive: true, force: true }); });
  setHeld(child.remote("held"));
  const claim = await archilWhereHeld({ signal: new AbortController().signal });
  const ws = (await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: AGENT, runId: RUN, archil: claim, log: () => {} })).workspace;
  const computer = fakeComputer(scratch);
  return {
    disk, ws, computer, scratch,
    /** How many writes the runner has pulled in pieces. */
    pieced: () => pieced,
    async attach() {
      // The computer's read-back of the run's folder, which never holds the token (the run's process can't ask for one).
      const attachable = { id: "c1", client: computer.client, readBack: async () => ({ ok: true, value: readBackOf({ kind: "archil", disk: disk.id, region: DISK.region, folder: ROOT }, EPOCH) }) };
      const attached = await ws.attach(attachable, { readBackOf: (spec, epoch) => readBackOf(spec, epoch), epoch: EPOCH });
      disk.delegate(ROOT);
      return attached;
    },
  };
}

/** The computer's calls that change its folder, from `from` on. */
const changes = (computer, from = 0) => computer.calls.slice(from).filter(([method]) => ["files.write", "files.move", "files.mkdir", "files.remove"].includes(method));

test("in a run's own process, web_save of a file past the run's channel's frame lands through the attached Workspace: the runner pulls it in pieces, nothing goes over the disk's file API", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  const bytes = csvOf(FRAME + 1);
  const url = "https://lists.example.org/uk-sanctions.csv";
  const saved = await webSave({ url, path: "lists/uk.csv" }, attached, netOf({ [url]: () => new Response(bytes, { status: 200, headers: { "content-type": "text/csv" } }) }));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.bytes, bytes.length);
  assert.equal(Buffer.compare(readFileSync(join(run.scratch, "lists", "uk.csv")), bytes), 0, "the list is in the computer's folder, byte for byte");
  assert.deepEqual(run.disk.refusedByDelegation, [], "nothing was written over the disk's file API while the mount holds it");
});

test("in a run's own process, a file whose base64 is past the frame but whose bytes are not lands through the attached Workspace: a frame carries the bytes as they are", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  // Its base64 is past FRAME; its bytes are a quarter under it.
  const bytes = csvOf(Math.floor((FRAME * 3) / 4) + 4096);
  assert.ok(Math.ceil(bytes.length / 3) * 4 > FRAME, "its base64 is past the frame");
  const url = "https://lists.example.org/eu-sanctions.csv";
  const saved = await webSave({ url, path: "lists/eu.csv" }, attached, netOf({ [url]: () => new Response(bytes, { status: 200, headers: { "content-type": "text/csv" } }) }));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(Buffer.compare(readFileSync(join(run.scratch, "lists", "eu.csv")), bytes), 0, "byte for byte");
  assert.deepEqual(run.disk.refusedByDelegation, []);
});

test("in a run's own process, a write and a create past the frame through the attached Workspace each land once, whole; a create never replaces what is there", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  const first = randomBytes(2 * FRAME + 5);
  const second = randomBytes(2 * FRAME + 9);
  await attached.write("media/a.bin", first);
  assert.equal(Buffer.compare(readFileSync(join(run.scratch, "media", "a.bin")), first), 0, "the write landed byte for byte");
  assert.equal(await attached.writeNew("media/b.bin", second), true, "the create made the file");
  assert.equal(Buffer.compare(readFileSync(join(run.scratch, "media", "b.bin")), second), 0, "the create landed byte for byte");
  assert.equal(await attached.writeNew("media/a.bin", second), false, "a create over a file there is refused");
  assert.equal(Buffer.compare(readFileSync(join(run.scratch, "media", "a.bin")), first), 0, "and the file is kept");
  // Each file moved into place once, never in parts.
  const moves = run.computer.calls.filter(([method, params]) => method === "files.move" && /media\/[ab]\.bin$/.test(params.to)).map(([, params]) => params.to);
  assert.deepEqual(moves, ["/workspace/media/a.bin", "/workspace/media/b.bin"]);
  assert.deepEqual(run.disk.refusedByDelegation, []);
});

test("in a run's own process, a write or a create through the attached Workspace of one piece crosses as one call, and of one byte more is pulled in pieces", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  const cases = [
    ["write of one piece", () => attached.write("media/w1.bin", randomBytes(PIECE)), 0],
    ["create of one piece", () => attached.writeNew("media/n1.bin", randomBytes(PIECE)), 0],
    ["string write of one piece", () => attached.write("media/s1.txt", "é".repeat(PIECE / 2)), 0],
    ["write of a piece and a byte", () => attached.write("media/w2.bin", randomBytes(PIECE + 1)), 1],
    ["create of a piece and a byte", () => attached.writeNew("media/n2.bin", randomBytes(PIECE + 1)), 1],
    ["string write of a piece and a byte", () => attached.write("media/s2.txt", `${"é".repeat(PIECE / 2)}a`), 1],
  ];
  for (const [what, call, pulled] of cases) {
    const before = run.pieced();
    await call();
    assert.equal(run.pieced() - before, pulled, `${what}: ${pulled ? "pulled in pieces" : "one call"}`);
  }
  assert.deepEqual(readdirSync(join(run.scratch, "media")).sort(), ["n1.bin", "n2.bin", "s1.txt", "s2.txt", "w1.bin", "w2.bin"]);
  assert.deepEqual(run.disk.refusedByDelegation, []);
});

test("in a run's own process with no computer, web_save of a file past the frame still lands on the run's disk in pieces (the unattached control)", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const bytes = csvOf(3 * FRAME + 7);
  const url = "https://lists.example.org/uk-sanctions.csv";
  const saved = await webSave({ url, path: "lists/uk.csv" }, run.ws, netOf({ [url]: () => new Response(bytes, { status: 200, headers: { "content-type": "text/csv" } }) }));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const made = run.disk.calls.filter((call) => (call.op === "putObject" || call.op === "createObject") && call.key === `${ROOT}/lists/uk.csv`);
  assert.deepEqual(made.map((call) => [call.op, call.size]), [["createObject", bytes.length]], "made once, whole, on the disk, by its create that never replaces");
  assert.deepEqual(run.computer.calls, [], "no computer was asked anything");
});

test("in a run's own process, web_save through the attached Workspace refuses a private host and a redirect to one on this side: the computer is asked for no write", { timeout: 60_000 }, async (t) => {
  const run = await heldRun(t);
  const attached = await run.attach();
  const from = run.computer.calls.length;
  const hop = "https://lists.example.org/moved.csv";
  const net = netOf({
    [hop]: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/sdn.csv" } }),
    "http://127.0.0.1/sdn.csv": () => new Response("name\nACME\n", { status: 200, headers: { "content-type": "text/csv" } }),
    "http://169.254.169.254/latest.csv": () => new Response("name\nACME\n", { status: 200, headers: { "content-type": "text/csv" } }),
  });
  for (const url of [hop, "http://127.0.0.1/sdn.csv", "http://169.254.169.254/latest.csv"]) {
    const saved = await webSave({ url, path: "lists/sdn.csv" }, attached, net);
    assert.equal(saved.ok, false, `${url}: ${JSON.stringify(saved)}`);
    assert.ok("refused" in saved, `${url} is refused, not failed: ${JSON.stringify(saved)}`);
  }
  assert.deepEqual(changes(run.computer, from), [], "the computer was asked for no write, move, folder or remove");
  assert.equal(existsSync(join(run.scratch, "lists")), false, "nothing is in the computer's folder");
  assert.deepEqual(run.disk.refusedByDelegation, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// In a run built by the spec (pi's and the CLI's), its computer mounting the run's folder: web_save goes through the
// computer, and on that path the guard and the folder's bounds hold as they do on the disk's file API.

const { KEY, mode2Run } = await import("./fixtures/mode2-mounted-run.mjs");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { bookedIn } = await import("../dist/paid-calls.js");

const CSV = "name,program\nACME LTD,SDGT\n";
const PRIVATE = ["http://127.0.0.1/sdn.csv", "http://10.0.0.7/sdn.csv", "http://[::1]/sdn.csv", "http://169.254.169.254/sdn.csv", "https://lists.example.org:8443/sdn.csv"];
const PUBLIC = "https://lists.example.org/sdn.csv";
const WEB = {
  search: { answers: [], default: { results: [] } },
  fetch: { answers: [], default: { text: "" } },
  save: { answers: [...PRIVATE, PUBLIC].map((url) => ({ url, text: CSV, content_type: "text/csv" })) },
};
const BODY = { tools: ["read", "write", "web_save"] };

/** web_save through the spec's own tool, inside a tool call of the run's as the harness makes it (the sandbox starts at the
 *  first that uses it), its answer as the model reads it. */
async function save(spec, url, path) {
  const tool = spec.session.tools.find((one) => one.name === "web_save");
  assert.ok(tool, `the run has web_save: ${spec.session.tools.map((one) => one.name).join(", ")}`);
  const callId = `save-${path}`;
  const result = await bookedIn({ call: callId, pause: async () => {} }, () => tool.call({ url, path }, { callId, signal: new AbortController().signal }));
  const text = typeof result === "string" ? result : result.text ?? result.content?.map((part) => part.text ?? "").join("");
  return JSON.parse(text);
}

/** The run claimed and its spec built, its sandbox then made by an earlier tool call of the run's (a read: the claim
 *  makes none, and web_save, which files in the run's folder, makes none either), so its mount holds the run's folder. */
async function mountedClaim(t, disk, harness, build) {
  const run = await mode2Run(t, { harness, disk, body: BODY, deps: { evalFakes: () => ({ web: WEB }) } });
  const { spec } = await run.claimNext(build);
  assert.deepEqual(run.mounts, [], "the claim mounted nothing: the sandbox starts at the run's first tool call that uses it");
  const read = spec.session.tools.find((one) => one.name === "read");
  await bookedIn({ call: "toolu_0", pause: async () => {} }, () => read.call({ path: "notes.md" }, { callId: "toolu_0", signal: new AbortController().signal })).catch(() => {});
  assert.equal(run.mounts.length, 1, "the run's computer mounts its folder");
  return { run, spec };
}

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`Mode 2, ${name}, a sandbox not made yet: web_save files in the run's folder on the disk and makes no sandbox`, { timeout: 120_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, body: BODY, deps: { evalFakes: () => ({ web: WEB }) } });
    const { spec } = await run.claimNext(build);
    const saved = await save(spec, PUBLIC, "lists/sdn.csv");
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.deepEqual(run.mounts, [], "no sandbox was made for it");
    assert.equal(Buffer.from(disk.files.get(`${KEY}/lists/sdn.csv`) ?? []).toString("utf8"), CSV, "on the disk, in the run's folder");
    assert.deepEqual(disk.refusedByDelegation, []);
  });

  test(`Mode 2, ${name}, its computer mounting the run's folder: web_save of a private host or a port other than 443 is refused on the host, and the computer is asked for no write`, { timeout: 120_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const { run, spec } = await mountedClaim(t, disk, harness, build);
    const from = run.computer.calls.length;
    for (const url of PRIVATE) {
      const answer = await save(spec, url, "lists/sdn.csv");
      assert.equal(answer.ok, false, `${url}: ${JSON.stringify(answer)}`);
      assert.ok("refused" in answer, `${url} is refused: ${JSON.stringify(answer)}`);
    }
    assert.deepEqual(changes(run.computer, from), [], "the computer was asked for no write, move, folder or remove");
    assert.equal(existsSync(join(run.scratch, "lists")), false, "nothing is in the run's folder");
    assert.deepEqual(disk.refusedByDelegation, []);
    // The same tool on a public host lands, through the computer.
    const saved = await save(spec, PUBLIC, "lists/sdn.csv");
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(readFileSync(join(run.scratch, "lists", "sdn.csv"), "utf8"), CSV);
  });

  test(`Mode 2, ${name}, its computer mounting the run's folder: web_save to "..", an absolute path or through a link out of the folder is refused, and nothing lands outside it`, { timeout: 120_000 }, async (t) => {
    const disk = new FakeArchilDisk();
    const { run, spec } = await mountedClaim(t, disk, harness, build);
    const outside = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "held-outside-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    // A link in the run's folder (one a program in the computer made) to a folder outside it.
    symlinkSync(outside, join(run.scratch, "out"));
    mkdirSync(join(run.scratch, "kept"));
    for (const path of ["../escaped.csv", "kept/../../escaped.csv", "/tmp/escaped.csv", "out/sdn.csv", "out/deeper/sdn.csv"]) {
      const answer = await save(spec, PUBLIC, path);
      assert.equal(answer.ok, false, `${path}: ${JSON.stringify(answer)}`);
      assert.ok("refused" in answer, `${path} is refused: ${JSON.stringify(answer)}`);
      assert.match(answer.refused, /stays in it|symbolic link/, `${path}: in the Workspace's words`);
    }
    assert.deepEqual(readdirSync(outside), [], "nothing landed through the link");
    assert.equal(existsSync(join(run.scratch, "..", "escaped.csv")), false, "nothing landed beside the run's folder");
    assert.deepEqual(disk.refusedByDelegation, []);
    assert.equal(disk.calls.some((call) => call.op === "putObject" && call.key.startsWith(`${KEY}/out`)), false, "and nothing on the disk's file API");
  });
}

test("in a run's own process whose runner holds a value, a text past the frame with the value across each piece's boundary lands cut, with and without a computer; split across two appends it never lands", { timeout: 60_000 }, async (t) => {
  const HELD = "not-a-secret-canary-scrub-big";
  const run = await heldRun(t, heldRedactor(secretRedactor([HELD])));
  const text = Buffer.alloc(3 * FRAME + 7, "x");
  for (let at = 99; at < text.length; at += 100) text[at] = 10;
  // The value at the start, and across the first three boundaries of the runner's pieces.
  for (const at of [3, PIECE - 10, 2 * PIECE - 5, 3 * PIECE - 1]) Buffer.from(HELD).copy(text, at);
  const before = run.pieced();
  await run.ws.write("big/a.txt", text);
  assert.ok(run.pieced() > before, "the write was pulled in pieces");
  const onDisk = Buffer.from(run.disk.files.get(`${ROOT}/big/a.txt`));
  assert.equal(onDisk.includes(Buffer.from(HELD)), false, "the disk holds the value");
  assert.equal(onDisk.toString("latin1").split("[redacted]").length - 1, 4, "each place it stood is cut");
  // Split across two appends, before the mount takes the folder over.
  await run.ws.write("s/f.txt", "head\n");
  await run.ws.append("s/f.txt", HELD.slice(0, 14));
  await assert.rejects(run.ws.append("s/f.txt", HELD.slice(14)), (error) => error.code === "REFUSED");
  assert.equal(Buffer.from(run.disk.files.get(`${ROOT}/s/f.txt`)).includes(Buffer.from(HELD)), false, "two appends joined to the value on the disk");
  const attached = await run.attach();
  await attached.write("media/a.txt", text);
  const inComputer = readFileSync(join(run.scratch, "media", "a.txt"));
  assert.equal(inComputer.includes(Buffer.from(HELD)), false, "the computer holds the value");
});
