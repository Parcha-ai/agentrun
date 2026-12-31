// What a save of a copied folder says of itself on its step line (computer.sync): the files it read, the requests that
// took, the slowest of them, how the bytes came (a copy downloaded in one go, or the daemon's own line) and, where it
// takes long, how long one ping took beside it (sync-tally.ts, synced-folder.ts syncOf).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostedProvider } from "@parcha/agentrun-computer";
import { stepMarks } from "../dist/step-marks.js";
import { stepMarksOf } from "../scripts/run-steps.mjs";
import { holdSynced, syncOf } from "../dist/workspace/synced-folder.js";
import { PING_AFTER_MS } from "../dist/workspace/sync-tally.js";

const { fakeHost } = await import("../../computer/test/fake-host.mjs");
const { fromCopy } = await import("../../computer/dist/hosted/copied-read.js");

const RUN = "01a00000-0000-7000-8000-000000000001";
const CHUNK = 512 * 1024;
const TIMEOUTS = { requestMs: 5_000, createMs: 5_000, uploadMs: 5_000, execMs: 5_000, helloMs: 5_000, probeMs: 5_000, listMs: 5_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0 };
const dir = mkdtempSync(join(tmpdir(), "sync-line-"));
writeFileSync(join(dir, "computerd"), "a stand-in for computerd, linux/amd64\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

const made = (result) => {
  assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
const done = { ok: true, value: undefined };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The saves of a folder that starts empty in the computer `client` reaches: `list` sets the files it then holds
 *  (path: size), each listing answered after `listingTakes` ms, `calls` is every request sent to it, `lines` each save's fields. */
async function saves(client, listingTakes = 0) {
  let entries = [];
  const calls = [];
  const lines = [];
  const put = new Map();
  const asked = {
    call(method, params, options) {
      calls.push(method);
      if (method.startsWith("tar.push.")) return Promise.resolve({ ok: true, value: { id: "push" } });
      if (method === "files.list") return pause(listingTakes).then(() => ({ ok: true, value: { entries, truncated: false } }));
      return client.call(method, params, options);
    },
    close() {},
  };
  const store = { async *entries() {}, async *read() {}, async readMeta() {}, async put(path, body) { put.set(path, body.length); return done; }, async mkdir() { return done; }, async remove() { return done; }, async meta() { return done; } };
  const folder = await holdSynced(store, asked, { entries: [], linkObjects: [], meta: { modes: {}, links: {} } });
  const sync = syncOf({ folder }, stepMarks(RUN, (line) => void lines.push(line)));
  return {
    calls,
    put,
    sync,
    list(files) {
      const dirs = new Set(Object.keys(files).filter((path) => path.includes("/")).map((path) => path.slice(0, path.indexOf("/"))));
      entries = [...[...dirs].map((path) => ({ path: `/workspace/${path}`, type: "dir", size: 0, mode: 0o755, mtimeMs: 1_000 })), ...Object.entries(files).map(([path, size], n) => ({ path: `/workspace/${path}`, type: "file", size, mode: 0o644, mtimeMs: 1_000 + n * 10_000 }))];
    },
    lines: () => stepMarksOf(lines.join("\n")).filter(({ step }) => step === "computer.sync").map(({ fields }) => fields),
  };
}

/** The one-chunk file and the directory of two files each hosted row saves. */
const FILES = { "note.txt": 11, "tree/big.bin": 3 * CHUNK + 7, "tree/small.txt": 5 };

/** A save of FILES out of a hosted computer whose host is made with `fakeOptions`: the save's fields, the requests sent. */
async function hosted(fakeOptions) {
  const fake = fakeHost(fakeOptions);
  const provider = new HostedProvider(fake.host, { daemonPath: join(dir, "computerd"), timeouts: TIMEOUTS });
  const ref = made(await provider.create({ image: "img", lifetimeMs: 600_000, network: "none" }, { requestId: `r-${Math.random()}` }));
  const [machine] = fake.machines.values();
  for (const [path, size] of Object.entries(FILES)) machine.files.set(`/workspace/${path}`, Buffer.alloc(size, 7));
  const connection = made(await provider.connect(ref));
  const save = await saves(connection.client);
  save.list(FILES);
  const before = save.calls.length;
  made(await save.sync());
  await connection.close();
  assert.deepEqual(Object.fromEntries(save.put), FILES, "every file landed");
  return { fields: save.lines()[0], calls: save.calls.slice(before) };
}

test("a save whose tar came as one downloaded copy says way=copy, and counts the copy as one request", async () => {
  const { fields, calls } = await hosted({ download: true });
  const reads = calls.filter((method) => method === "tar.pull.read").length;
  assert.ok(reads >= 4, `the tar was read in ${reads} pieces`);
  assert.deepEqual([fields.files, fields.way, fields.requests], ["3", "copy", String(calls.length - reads + 1)], calls.join(" "));
  assert.match(fields.slowest_ms, /^\d+$/);
  assert.ok(Number(fields.slowest_ms) <= Number(fields.fetch_ms) + 1_000);
  assert.equal(fields.ping_ms, undefined, "a short save sends no ping");
  assert.ok(!calls.includes("ping"));
});

test("a save says how long the computer's folder took to be listed whole: every page, and none of the reads after it", async () => {
  const save = await saves({ call: async () => (await pause(400), { ok: true, value: { data: Buffer.alloc(4).toString("base64"), eof: true, size: 4 } }) }, 150);
  save.list({ "s.txt": 4 });
  made(await save.sync());
  const [{ list_ms, fetch_ms }] = save.lines();
  assert.ok(Number(list_ms) >= 149 && Number(list_ms) < 400, `list_ms ${list_ms}`);
  assert.ok(Number(fetch_ms) >= 399, `fetch_ms ${fetch_ms}`);
});

test("a save whose tar came over the daemon's line says way=line and counts every piece: a host with no download, and one whose copy fails", async () => {
  for (const fakeOptions of [{}, { download: true, treePieces: "fail" }]) {
    const { fields, calls } = await hosted(fakeOptions);
    assert.deepEqual([fields.files, fields.way, fields.requests], ["3", "line", String(calls.length)], JSON.stringify(fakeOptions));
  }
});

/** A tar of one file, as computerd makes one. */
async function tarOfFile(name, size) {
  const { tarOf } = await import("@parcha/agentrun-computer");
  return Buffer.from(await tarOf([{ name, type: "file", mode: 0o644, body: Buffer.alloc(size, 3) }]));
}

test("a save with one tar from a copy and one over the line says way=both; one of small files alone, way=line", async () => {
  const size = CHUNK + 9;
  const pulls = new Map();
  const save = await saves({
    async call(method, params) {
      if (method === "files.read") return { ok: true, value: { data: Buffer.alloc(4).toString("base64"), eof: true, size: 4 } };
      if (method === "tar.pull.begin") {
        const name = params.path.slice("/workspace/".length);
        pulls.set(name, { tar: await tarOfFile(name, size), at: 0 });
        return { ok: true, value: { id: name } };
      }
      if (method !== "tar.pull.read") return { ok: true, value: {} };
      const pull = pulls.get(params.id);
      const data = pull.tar.subarray(pull.at, (pull.at += CHUNK));
      const value = { data: data.toString("base64"), eof: data.length < CHUNK };
      const answer = { ok: true, value };
      return params.id === "a.bin" ? fromCopy(answer) : answer;
    },
  });
  save.list({ "s.txt": 4 });
  made(await save.sync());
  save.list({ "s.txt": 4, "a.bin": size, "b.bin": size });
  made(await save.sync());
  const [small, both] = save.lines();
  assert.deepEqual([small.files, small.way], ["1", "line"]);
  assert.equal(both.way, "both");
});

/** A save of one small file whose read takes `readMs`, its ping answered as `ping` does: its fields, its length. */
async function slow(readMs, ping) {
  const signals = [];
  const save = await saves({
    async call(method, _params, options) {
      if (method === "ping") {
        signals.push(options.signal);
        return ping(options.signal);
      }
      await pause(readMs);
      return { ok: true, value: { data: Buffer.alloc(4).toString("base64"), eof: true, size: 4 } };
    },
  });
  save.list({ "s.txt": 4 });
  const began = performance.now();
  made(await save.sync());
  return { fields: save.lines()[0], took: performance.now() - began, signals };
}

test("a save that takes long sends one ping beside its reads and says how long it took; its slowest request is the read's", async () => {
  const { fields, signals } = await slow(PING_AFTER_MS + 700, async () => (await pause(120), { ok: true, value: {} }));
  assert.equal(signals.length, 1, "one ping");
  assert.ok(Number(fields.ping_ms) >= 119 && Number(fields.ping_ms) < 700, `ping_ms ${fields.ping_ms}`);
  assert.ok(Number(fields.slowest_ms) >= PING_AFTER_MS + 699, `slowest_ms ${fields.slowest_ms}`);
  assert.equal(fields.requests, "2", "the listing and the read: the ping is not the save's");
  const short = await slow(500, async () => ({ ok: true, value: {} }));
  assert.deepEqual([short.signals.length, short.fields.ping_ms], [0, undefined], "one well under that sends none");
});

test("a ping that never answers, is refused or throws makes no save longer or fail: ping_ms=none or refused, and it is given up as the save ends", async () => {
  const pings = {
    silent: (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "aborted", message: "aborted" } }))),
    refused: async () => ({ ok: false, error: { code: "gone", message: "the connection closed" } }),
    throws: () => { throw new Error("not connected"); },
  };
  const all = await Promise.all(Object.entries(pings).map(async ([how, ping]) => [how, await slow(PING_AFTER_MS + 300, ping)]));
  for (const [how, { fields, took, signals }] of all) {
    assert.equal(fields.ping_ms, how === "silent" ? "none" : "refused", how);
    assert.equal(fields.failed, undefined, how);
    assert.ok(took < PING_AFTER_MS + 2_000, `${how}: the save took ${took} ms`);
    assert.equal(signals[0].aborted, true, `${how}: no ping outlives its save`);
  }
});

test("a save that ends, or is cut, while its ping is out leaves nothing over: an answer that comes later writes no line and changes none", async () => {
  for (const cut of [false, true]) {
    let out;
    const save = await saves({
      async call(method, _params, options) {
        if (method === "ping") {
          out = options.signal;
          await new Promise((given) => out.addEventListener("abort", given, { once: true }));
          await pause(300);
          return { ok: true, value: {} };
        }
        await pause(PING_AFTER_MS + 300);
        return cut ? { ok: false, error: { code: "internal", message: "cut" } } : { ok: true, value: { data: Buffer.alloc(4).toString("base64"), eof: true, size: 4 } };
      },
    });
    save.list({ "s.txt": 4 });
    assert.equal((await save.sync()).ok, !cut);
    const lines = save.lines();
    assert.deepEqual([lines[0].ping_ms, out.aborted], ["none", true], `cut ${cut}`);
    const asked = save.calls.length;
    await pause(600);
    assert.deepEqual([save.lines(), save.calls.length], [lines, asked], `cut ${cut}: nothing came after it`);
  }
});
