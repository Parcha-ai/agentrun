// A streamed read of a file on the disk whose connection breaks part way (workspace/archil-disk.ts getRangeStream): it goes
// on from the byte it broke at, only while the object's ETag, size and Last-Modified are the same, on a bounded number of tries; so one
// broken connection while a run's folder is copied into its new computer does not fail the run's start. Over loopback
// gateways: HTTP/1 whose socket is closed under the body, and HTTP/2 over TLS written frame by frame here, so a stream
// can be reset and a session broken with invalid frames (Node's client gives up on a session after too many of them).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import { TarReader } from "@parcha/agentrun-computer";
import { Agent, fetch as undiciFetch } from "undici";
import { archilDisk, archilWorkspace, runKey } from "../dist/workspace/index.js";
import { READ_TRIES, READ_WAIT_MS } from "../dist/workspace/archil-disk.js";
import { heldFolderStore } from "../dist/workspace/held-files.js";
import { fencedStore, holdSynced, notingStore, storedFolder } from "../dist/workspace/synced-folder.js";

const DISK = "dsk-00000000000000a9";
const ROOT = runKey("acme", "r1");
const PATH = "inputs/data.part01";
const SIZE = 300_000;
const BODY = Buffer.from(Uint8Array.from({ length: SIZE }, (_, i) => (i * 131 + (i >> 11)) & 0xff));
const V1 = '"v1"';
const [T1, T2] = ["Thu, 24 Dec 2026 19:06:19 GMT", "Thu, 24 Dec 2026 19:06:22 GMT"];

const read = async (disk, signal) => {
  const parts = [];
  for await (const chunk of disk.getRangeStream(`${ROOT}/${PATH}`, `bytes=0-${SIZE - 1}`, signal)) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};

/** A gateway over HTTP/1. `answer(n, { first, response, seen })` answers the n-th read of the file, from 1. */
async function gateway(t, answer, singleStreamAttempt = false) {
  const seen = [];
  const server = createServer((request, response) => {
    if (request.url === `/api/disks/${DISK}`) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
    }
    // Anything else on this machine that asks a listening port what it is.
    if (request.headers.range === undefined) {
      response.writeHead(404);
      return response.end();
    }
    const first = Number(/^bytes=(\d+)-/.exec(request.headers.range)[1]);
    seen.push({ first, ifMatch: request.headers["if-match"], method: request.method });
    answer(seen.length, { first, response, seen });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { seen, disk: archilDisk({ singleStreamAttempt, disk: DISK, region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` }) };
}

test("a preview asks for the first byte of a link once", async (t) => {
  const { disk, seen } = await gateway(t, (_, { response }) => response.writeHead(501).end(), true);
  const folder = archilWorkspace(disk, ROOT).syncStore();
  await assert.rejects(folder.read(PATH, 1)[Symbol.asyncIterator]().next(), error => error.cause?.status === 501);
  assert.equal(seen.length, 1);
});

/** The file from `first`, as a 206 with `etag` (null: none); with `cut`, `cut` bytes of it and then the socket closed. */
function part(response, first, { etag = V1, cut, body = BODY, total = SIZE, modified } = {}) {
  response.writeHead(206, { "content-range": `bytes ${first}-${SIZE - 1}/${total}`, "content-length": SIZE - first, ...(etag === null ? {} : { etag }), ...(modified === undefined ? {} : { "last-modified": modified }) });
  if (cut === undefined) return response.end(body.subarray(first));
  const close = () => setTimeout(() => response.socket.destroy(), 20);
  if (cut === 0) {
    response.flushHeaders();
    return close();
  }
  response.write(body.subarray(first, first + cut), close);
}

/** The words a claim is given for a failed read. */
async function said(disk) {
  const store = archilWorkspace(disk, ROOT).syncStore();
  try {
    for await (const _ of store.read(PATH, SIZE));
  } catch (error) {
    return error.message;
  }
  return assert.fail("the read did not fail");
}

for (const breaks of [0, 1, 2]) {
  test(`a complete read with ${breaks} interruptions logs only a resumed read, once and without file or endpoint details`, async (t) => {
    const { disk } = await gateway(t, (n, { first, response }) =>
      part(response, first, { etag: '"private-endpoint-words"', cut: n <= breaks ? 50_000 : undefined }));
    const lines = [];
    const store = archilWorkspace(disk, ROOT, { tell: { runId: "r1", log: (line) => lines.push(line) } }).syncStore();
    const parts = [];
    for await (const chunk of store.read(PATH, SIZE)) parts.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(parts), BODY);
    assert.equal(lines.length, breaks === 0 ? 0 : 1);
    if (breaks) {
      assert.doesNotMatch(lines[0], /inputs|data\.part01|private-endpoint-words|127\.0\.0\.1|loopback-dummy/);
      assert.match(lines[0], new RegExp(`^at=\\S+ event=archil_read_resumed tries=${breaks + 1} bytes=${SIZE} elapsed_ms=\\d+$`));
    }
  });
}

test("stopping part way through the second reply logs no completed read", async (t) => {
  const { disk, seen } = await gateway(t, (n, { first, response }) => part(response, first, n === 1 ? { cut: 50_000 } : {}));
  const lines = [];
  const store = archilWorkspace(disk, ROOT, { tell: { runId: "r1", log: (line) => lines.push(line) } }).syncStore();
  const parts = [];
  for await (const chunk of store.read(PATH, SIZE)) {
    parts.push(Buffer.from(chunk));
    if (seen.length === 2) break;
  }
  const got = Buffer.concat(parts);
  assert.ok(got.length > 50_000 && got.length < SIZE);
  assert.deepEqual(got, BODY.subarray(0, got.length));
  assert.deepEqual(lines, []);
});

test("a resumed read that fails logs only the original failure", async (t) => {
  const { disk } = await gateway(t, (n, { first, response }) => part(response, first, n === 1 ? { cut: 50_000 } : { etag: '"v2"' }));
  const lines = [];
  const store = archilWorkspace(disk, ROOT, { tell: { runId: "r1", log: (line) => lines.push(line) } }).syncStore();
  const parts = [];
  await assert.rejects(async () => {
    for await (const chunk of store.read(PATH, SIZE)) parts.push(Buffer.from(chunk));
  }, /changed while it was being read/);
  assert.deepEqual(Buffer.concat(parts), BODY.subarray(0, 50_000));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /read "inputs\/data\.part01"/);
});

test("a closed connection part way: the read goes on from there, names the version it read, and gives the whole file", async (t) => {
  const { disk, seen } = await gateway(t, (n, { first, response }) => part(response, first, n === 1 ? { cut: 100_000 } : {}));
  assert.ok((await read(disk)).equals(BODY));
  assert.deepEqual(seen, [{ first: 0, ifMatch: undefined, method: "GET" }, { first: 100_000, ifMatch: V1, method: "GET" }]);
});

test("a run's folder is copied into its new computer although the connection broke once while its input was read", async (t) => {
  const { disk, seen } = await gateway(t, (n, { first, response }) => part(response, first, n === 1 ? { cut: 100_000 } : {}));
  const landed = new Map();
  const tar = new TarReader();
  const listed = [];
  const client = {
    async call(method, params) {
      if (method === "tar.push.begin") return { ok: true, value: { id: "push-1" } };
      if (method === "tar.push.write") {
        for (const entry of tar.push(Buffer.from(params.data, "base64"))) {
          if (entry.type === "file") landed.set(entry.name, Buffer.from(entry.body));
          listed.push({ path: `/workspace/${entry.name}`, type: entry.type, size: entry.body?.length ?? 0, mode: entry.mode, mtimeMs: 946_684_800_000 });
        }
        return { ok: true, value: {} };
      }
      if (method === "tar.push.end") return { ok: true, value: { entries: listed.length } };
      if (method === "files.list") return { ok: true, value: { entries: params.path === "/workspace" ? listed : [], truncated: false } };
      return { ok: false, error: { code: "unsupported", message: method } };
    },
    close() {},
  };
  const stored = { entries: [{ path: "inputs", type: "dir", size: 0 }, { path: PATH, type: "file", size: SIZE }], meta: { modes: {}, links: {} }, linkObjects: [] };
  await holdSynced(archilWorkspace(disk, ROOT).syncStore(), client, stored);
  assert.ok(landed.get(PATH).equals(BODY));
  assert.equal(seen.length, 2);
});

test("a reply that ends early without an error is a broken one too", async (t) => {
  const { disk, seen } = await gateway(t, (n, { first, response }) => {
    if (n > 1) return part(response, first);
    // Chunked, so nothing but its Content-Range says how long it is.
    response.writeHead(206, { "content-range": `bytes ${first}-${SIZE - 1}/${SIZE}`, etag: V1 });
    response.end(BODY.subarray(0, 100_000));
  });
  assert.ok((await read(disk)).equals(BODY));
  assert.deepEqual(seen.map(({ first }) => first), [0, 100_000]);
});

test("a second answer that is the whole file doubles no byte", async (t) => {
  const { disk, seen } = await gateway(t, (n, { first, response }) => {
    if (n === 1) return part(response, first, { cut: 100_000 });
    response.writeHead(200, { "content-length": SIZE, etag: V1 });
    response.end(BODY);
  });
  const got = await read(disk);
  assert.equal(got.length, SIZE);
  assert.ok(got.equals(BODY));
  assert.equal(seen[1].first, 100_000);
});

test("the rest of another version is not put after the first part: refused by the gateway (412), or another ETag, none, another size or another Last-Modified", async (t) => {
  const other = Buffer.alloc(SIZE, 7);
  for (const [name, second, words] of [
    ["412", (response) => { response.writeHead(412); response.end(); }, /changed while it was being read/],
    ["another ETag", (response, first) => part(response, first, { etag: '"v2"', body: other }), /changed while it was being read/],
    ["another ETag, whole", (response) => { response.writeHead(200, { "content-length": SIZE, etag: '"v2"' }); response.end(other); }, /changed while it was being read/],
    ["no ETag", (response, first) => part(response, first, { etag: null, body: other }), /gave no version of the file/],
    // Written in place: the ETag as it was.
    ["another size", (response, first) => part(response, first, { total: SIZE + 100, body: other }), /changed while it was being read/],
    ["another size, whole", (response) => { response.writeHead(200, { "content-length": SIZE + 1, etag: V1 }); response.end(Buffer.alloc(SIZE + 1, 7)); }, /changed while it was being read/],
    ["another Last-Modified", (response, first) => part(response, first, { modified: T2, body: other }), /changed while it was being read/],
    ["now shorter", (response) => { response.writeHead(416); response.end(); }, /changed while it was being read/],
  ]) {
    const { disk, seen } = await gateway(t, (n, { first, response }) => (n % 2 === 1 ? part(response, first, { cut: 100_000, modified: T1 }) : second(response, first)));
    const got = [];
    await assert.rejects(async () => {
      for await (const chunk of disk.getRangeStream(`${ROOT}/${PATH}`, `bytes=0-${SIZE - 1}`)) got.push(Buffer.from(chunk));
    }, { name: "ReadBroke" }, name);
    assert.ok(Buffer.concat(got).equals(BODY.subarray(0, 100_000)), `${name}: only the first version's bytes were handed on`);
    assert.equal(seen.length, 2, name);
    assert.match(await said(disk), words, name);
  }
});

test("a size or a Last-Modified that only one answer gives is not compared, and one the first gave is held against every later one", async (t) => {
  for (const [first, second] of [[{ modified: T1 }, {}], [{}, { modified: T1 }], [{ total: "*" }, {}], [{}, { total: "*" }]]) {
    const { disk } = await gateway(t, (n, { first: at, response }) => part(response, at, n === 1 ? { cut: 100_000, ...first } : second));
    assert.ok((await read(disk)).equals(BODY), JSON.stringify([first, second]));
  }
  // The second answer says no time, the third another one than the first.
  const { disk, seen } = await gateway(t, (n, { first, response }) => part(response, first, [{ cut: 1_000, modified: T1 }, { cut: 1_000 }, { modified: T2 }][n - 1]));
  await assert.rejects(read(disk), { name: "ReadBroke", why: "changed" });
  assert.equal(seen.length, 3);
});

test("a file with no strong ETag: read again from its start where no byte was handed on, else refused with no second request", async (t) => {
  for (const etag of [null, 'W/"v1"']) {
    const none = await gateway(t, (n, { first, response }) => part(response, first, n === 1 ? { etag, cut: 0 } : { etag }));
    assert.ok((await read(none.disk)).equals(BODY));
    assert.deepEqual(none.seen.map(({ first, ifMatch }) => [first, ifMatch]), [[0, undefined], [0, undefined]]);

    const some = await gateway(t, (_, { first, response }) => part(response, first, { etag, cut: 100_000 }));
    assert.match(await said(some.disk), /read "inputs\/data\.part01": the connection to Archil broke while the file was being read \(UND_ERR_SOCKET\), and Archil gave no version of the file/);
    assert.equal(some.seen.length, 1);
  }
});

test(`a connection that breaks on every try ends after ${READ_TRIES} requests though each got further, in words naming the file and what failed`, async (t) => {
  const { disk, seen } = await gateway(t, (_, { first, response }) => part(response, first, { cut: 1_000 }));
  const words = await said(disk);
  assert.equal(words, `read "inputs/data.part01": the connection to Archil broke while the file was being read (UND_ERR_SOCKET), on the last of ${READ_TRIES} tries. Try again in a minute.`);
  assert.deepEqual(seen.map(({ first }) => first), Array.from({ length: READ_TRIES }, (_, i) => i * 1_000));
});

test("the time spent waiting for replies is bounded over all the tries, however few were made", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const { disk, seen } = await gateway(t, (n, { first, response }) => {
    // The second reply came after more than the whole wait.
    if (n === 2) t.mock.timers.setTime(Date.now() + READ_WAIT_MS + 1);
    part(response, first, { cut: 1_000 });
  });
  await assert.rejects(read(disk), { name: "ReadBroke", why: "spent", tries: 2 });
  assert.equal(seen.length, 2);
});

test("a file that is not there, or that is refused, is asked for once, at the start and after a break", async (t) => {
  for (const status of [404, 403]) {
    const refused = (response) => {
      response.writeHead(status);
      response.end();
    };
    const start = await gateway(t, (_, { response }) => refused(response));
    await assert.rejects(read(start.disk), { status });
    assert.equal(start.seen.length, 1);
    const later = await gateway(t, (n, { first, response }) => (n === 1 ? part(response, first, { cut: 1_000 }) : refused(response)));
    await assert.rejects(read(later.disk), { status });
    assert.equal(later.seen.length, 2);
  }
});

test("a link (501) is asked for once", async (t) => {
  const { disk, seen } = await gateway(t, (n, { response }) => { response.writeHead(501); response.end(); });
  await assert.rejects(disk.getRange(`${ROOT}/${PATH}`, "bytes=0-0"), (error) => error.status === 501);
  assert.equal(seen.length, 1);
});

test("a stopped run ends the read at once, in a pause between tries and while it waits for a reply, through every store a claim wraps", { timeout: 20_000 }, async (t) => {
  const stop = new Error("the run was stopped");
  for (const [name, answer, requests] of [
    ["in a pause", (n, { first, response }) => part(response, first, { cut: 1_000 }), 3],
    ["waiting for a reply", (n, { first, response }) => { if (n < 3) part(response, first, { cut: 1_000 }); }, 3],
  ]) {
    const { disk, seen } = await gateway(t, answer);
    const noted = [];
    const redact = Object.assign((text) => text, { values: [] });
    const store = notingStore(fencedStore(heldFolderStore(archilWorkspace(disk, ROOT).syncStore(), redact), async () => true), (words) => noted.push(words));
    const abort = new AbortController();
    // The third request is out 600 ms in; the pause after it is 800 ms.
    let at;
    const watch = setInterval(() => {
      if (seen.length < requests || at !== undefined) return;
      at = 0;
      setTimeout(() => { at = performance.now(); abort.abort(stop); }, 200);
    }, 5);
    t.after(() => clearInterval(watch));
    await assert.rejects(async () => { for await (const _ of store.read(PATH, SIZE, abort.signal)); }, (error) => error === stop, name);
    const ended = performance.now() - at;
    assert.ok(ended < 400, `${name}: ended ${Math.round(ended)} ms after the stop`);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(seen.length, requests, `${name}: no request after the stop`);
    assert.deepEqual(noted, [], `${name}: a stop is no failure of the disk's`);
  }
});

/** The folder's record (sync.json), which a start reads whole before it copies the files. */
const META = Buffer.from(JSON.stringify({ modes: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`bin/tool-${i}.sh`, 0o755])), links: {} }));
function record(response, { cut, body = META } = {}) {
  response.writeHead(206, { "content-range": `bytes 0-${body.length - 1}/${body.length}`, "content-length": body.length });
  if (cut === undefined) return response.end(body);
  response.write(body.subarray(0, cut), () => setTimeout(() => response.socket.destroy(), 20));
}
const metaOf = (disk, signal) => archilWorkspace(disk, ROOT).syncStore().readMeta(signal);

test("the folder's record, read whole: broken once it is read again from its start, nothing kept of the first try", async (t) => {
  // The second answer is another version, so any byte kept from the first would show.
  const now = Buffer.from(JSON.stringify({ modes: { "a.sh": 0o700 }, links: {} }));
  const { disk, seen } = await gateway(t, (n, { response }) => (n === 1 ? record(response, { cut: 1_000 }) : record(response, { body: now })));
  assert.deepEqual((await metaOf(disk)).modes, { "a.sh": 0o700 });
  assert.deepEqual(seen.map(({ first, ifMatch }) => [first, ifMatch]), [[0, undefined], [0, undefined]]);
});

test("the folder's record: a reply that ends early without an error is read again", async (t) => {
  const { disk, seen } = await gateway(t, (n, { response }) => {
    if (n > 1) return record(response);
    response.writeHead(206, { "content-range": `bytes 0-${META.length - 1}/${META.length}` });
    response.end(META.subarray(0, 1_000));
  });
  assert.equal(Object.keys((await metaOf(disk)).modes).length, 400);
  assert.equal(seen.length, 2);
});

test(`the folder's record: broken on every try it ends after ${READ_TRIES} requests, in words naming it and what failed`, async (t) => {
  const { disk, seen } = await gateway(t, (_, { response }) => record(response, { cut: 1_000 }));
  await assert.rejects(metaOf(disk), { message: `the folder's sync.json: read ".": the connection to Archil broke while the file was being read (UND_ERR_SOCKET), on the last of ${READ_TRIES} tries. Try again in a minute.` });
  assert.equal(seen.length, READ_TRIES);
});

test("the folder's record: the time spent waiting for replies is bounded too", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const { disk, seen } = await gateway(t, (n, { response }) => {
    if (n === 2) t.mock.timers.setTime(Date.now() + READ_WAIT_MS + 1);
    record(response, { cut: 1_000 });
  });
  await assert.rejects(disk.getRange(`${ROOT}/x`, `bytes=0-${META.length - 1}`), { name: "ReadBroke", why: "spent", tries: 2 });
  assert.equal(seen.length, 2);
});

test("the folder's record: not there is none, refused is an error, each asked for once", async (t) => {
  for (const status of [404, 403]) {
    const { disk, seen } = await gateway(t, (_, { response }) => {
      response.writeHead(status);
      response.end();
    });
    if (status === 404) assert.equal(await metaOf(disk), undefined);
    else await assert.rejects(metaOf(disk), /the folder's sync\.json: read/);
    assert.equal(seen.length, 1, String(status));
  }
});

test("the folder's record: a stopped run ends its read at once, through the folder's listing and every store a claim wraps", { timeout: 20_000 }, async (t) => {
  // In the pause after the third request, then while the third waits for its reply.
  for (const pauses of [true, false]) {
    const { disk, seen } = await gateway(t, (n, { response }) => { if (pauses || n < 3) record(response, { cut: 1_000 }); });
    // No listing on this gateway: the folder is empty but for its record.
    disk.listPage = async () => ({ objects: [], commonPrefixes: [] });
    const redact = Object.assign((text) => text, { values: [] });
    const store = notingStore(fencedStore(heldFolderStore(archilWorkspace(disk, ROOT).syncStore(), redact), async () => true), () => {});
    const stop = new Error("the run was stopped");
    const abort = new AbortController();
    const failed = assert.rejects(storedFolder(store, undefined, abort.signal), (error) => error === stop);
    while (seen.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const at = performance.now();
    abort.abort(stop);
    await failed;
    assert.ok(performance.now() - at < 400);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(seen.length, 3);
  }
});

const frame = (type, flags, id, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(9);
  head.writeUIntBE(body.length, 0, 3);
  head[3] = type;
  head[4] = flags;
  head.writeUInt32BE(id, 5);
  return Buffer.concat([head, body]);
};
const DATA = 0, HEADERS = 1, RST_STREAM = 3, SETTINGS = 4, WINDOW_UPDATE = 8;
const header = (name, value) => Buffer.concat([Buffer.from([0, name.length]), Buffer.from(name), Buffer.from([value.length]), Buffer.from(value)]);

test("an HTTP/2 stream reset part way, and a session broken with invalid frames: the read goes on, and the whole file is given", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-read-again-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  if (made.status !== 0) return t.skip("the openssl CLI can't make a certificate here");
  // Small enough for the client's first flow-control window.
  const size = 40_000;
  const body = BODY.subarray(0, size);
  // The process's fetch, speaking HTTP/2 to this gateway alone (its certificate is this test's own).
  const plain = globalThis.fetch;
  t.after(() => { globalThis.fetch = plain; });

  for (const [name, breaks, code] of [
    ["reset stream", (socket, id) => socket.write(frame(RST_STREAM, 0, id, Buffer.from([0, 0, 0, 2]))), "ERR_HTTP2_STREAM_ERROR"],
    ["invalid frames", (socket, id) => socket.write(Buffer.concat(Array.from({ length: 3_000 }, () => frame(WINDOW_UPDATE, 0, id + 100, Buffer.alloc(4))))), "ERR_HTTP2_ERROR"],
  ]) {
    let requests = 0;
    let always = false;
    const sockets = new Set();
    const server = tls.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")), ALPNProtocols: ["h2"] }, (socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.write(frame(SETTINGS, 0, 0));
      let held = Buffer.alloc(0);
      let greeted = false;
      socket.on("data", (bytes) => {
        held = Buffer.concat([held, bytes]);
        if (!greeted) {
          if (held.length < 24) return;
          held = held.subarray(24);
          greeted = true;
        }
        while (held.length >= 9 && held.length >= 9 + held.readUIntBE(0, 3)) {
          const [type, flags, id] = [held[3], held[4], held.readUInt32BE(5)];
          held = held.subarray(9 + held.readUIntBE(0, 3));
          if (type === SETTINGS && !(flags & 1)) socket.write(frame(SETTINGS, 1, 0));
          if (type !== HEADERS) continue;
          // Every answer is the whole file (a 200), so the request's own compressed headers need no reading here.
          socket.write(frame(HEADERS, 4, id, Buffer.concat([header(":status", "200"), header("content-length", String(size)), header("etag", V1)])));
          if (++requests === 1 || always) {
            socket.write(frame(DATA, 0, id, body.subarray(0, 9_000)));
            setTimeout(() => breaks(socket, id), 30);
            continue;
          }
          for (let at = 0; at < size; at += 10_000) socket.write(frame(DATA, at + 10_000 >= size ? 1 : 0, id, body.subarray(at, at + 10_000)));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const agent = new Agent({ allowH2: true, connect: { rejectUnauthorized: false } });
    const failures = [];
    globalThis.fetch = (url, init) => undiciFetch(url, { ...init, dispatcher: agent });
    const base = `https://127.0.0.1:${server.address().port}`;
    const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
    const store = archilWorkspace(disk, ROOT).syncStore();
    try {
      const parts = [];
      for await (const chunk of store.read(PATH, size)) parts.push(Buffer.from(chunk));
      assert.ok(Buffer.concat(parts).equals(body), name);
      assert.equal(requests, 2, name);
      // The same break on every try, so the row is known to meet the failure it names.
      always = true;
      await assert.rejects(async () => { for await (const _ of store.read(PATH, size)); }, (error) => {
        failures.push(error.message);
        return error.message.includes(`(${code})`) && error.message.includes(`${READ_TRIES} tries`);
      }, `${name}: ${failures.join()}`);
    } finally {
      for (const socket of sockets) socket.destroy();
      await agent.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

// Small reads and a long one on the same connection.
for (const [kind, small] of [
  ["read whole", async (disk, key, size) => (await disk.getRange(key, `bytes=0-${size - 1}`)).body],
  ["streamed", async (disk, key, size) => {
    const parts = [];
    for await (const chunk of disk.getRangeStream(key, `bytes=0-${size - 1}`)) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts);
  }],
]) {
  test(`many small files, ${kind}, beside a long read on the same connection: the long read ends whole on its first request`, { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-read-end-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    if (made.status !== 0) return t.skip("the openssl CLI can't make a certificate here");
    const [long, short] = [30_000, 2_000];
    const headers = (id, size) => frame(HEADERS, 4, id, Buffer.concat([header(":status", "206"), header("content-range", `bytes 0-${size - 1}/${size}`), header("content-length", String(size)), header("etag", V1)]));
    let sessions = 0;
    let requests = 0;
    let endLong;
    const sockets = new Set();
    const server = tls.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")), ALPNProtocols: ["h2"] }, (socket) => {
      sessions++;
      sockets.add(socket);
      socket.on("error", () => {});
      socket.write(frame(SETTINGS, 0, 0));
      let held = Buffer.alloc(0);
      let greeted = false;
      socket.on("data", (bytes) => {
        held = Buffer.concat([held, bytes]);
        if (!greeted) {
          if (held.length < 24) return;
          held = held.subarray(24);
          greeted = true;
        }
        while (held.length >= 9 && held.length >= 9 + held.readUIntBE(0, 3)) {
          const [type, flags, id] = [held[3], held[4], held.readUInt32BE(5)];
          held = held.subarray(9 + held.readUIntBE(0, 3));
          if (type === SETTINGS && !(flags & 1)) socket.write(frame(SETTINGS, 1, 0));
          if (type !== HEADERS) continue;
          // The first request is the long read's: its first half now, the rest once the small ones are done.
          if (++requests === 1) {
            socket.write(Buffer.concat([headers(id, long), frame(DATA, 0, id, BODY.subarray(0, long / 2))]));
            endLong = () => socket.write(Buffer.concat([frame(DATA, 0, id, BODY.subarray(long / 2, long)), frame(DATA, 1, id)]));
          } else socket.write(Buffer.concat([headers(id, short), frame(DATA, 0, id, BODY.subarray(0, short)), frame(DATA, 1, id)]));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const agent = new Agent({ allowH2: true, connections: 1, connect: { rejectUnauthorized: false } });
    const plain = globalThis.fetch;
    globalThis.fetch = (url, init) => undiciFetch(url, { ...init, dispatcher: agent });
    try {
      const base = `https://127.0.0.1:${server.address().port}`;
      const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
      const parts = [];
      let begun;
      const first = new Promise((resolve) => (begun = resolve));
      const reading = (async () => {
        for await (const chunk of disk.getRangeStream("long", `bytes=0-${long - 1}`)) {
          parts.push(Buffer.from(chunk));
          begun();
        }
      })();
      reading.catch(() => begun());
      await first;
      let next = 0;
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (next++ < 1_100) assert.ok(Buffer.from(await small(disk, `small-${next}`, short)).equals(BODY.subarray(0, short)), "a small file is whole");
      }));
      endLong();
      await reading;
      assert.ok(Buffer.concat(parts).equals(BODY.subarray(0, long)), "the long read is whole");
      assert.deepEqual({ sessions, requests }, { sessions: 1, requests: 1_101 });
    } finally {
      globalThis.fetch = plain;
      for (const socket of sockets) socket.destroy();
      await agent.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

// A body whose every byte came and whose end does not.
for (const [kind, readWhole] of [
  ["read whole", async (disk, signal) => Buffer.from((await disk.getRange(`${ROOT}/${PATH}`, `bytes=0-${SIZE - 1}`, signal)).body)],
  ["streamed", read],
]) {
  const endless = (t) => gateway(t, (_, { response }) => {
    response.writeHead(206, { "content-range": `bytes 0-${SIZE - 1}/${SIZE}`, etag: V1 });
    response.write(BODY);
  });

  test(`a body whose end never comes, ${kind}: the whole file is given after a second at most, on one request`, { timeout: 20_000 }, async (t) => {
    const { disk, seen } = await endless(t);
    const at = Date.now();
    assert.ok((await readWhole(disk)).equals(BODY));
    const took = Date.now() - at;
    assert.ok(took >= 900 && took < 2_500, `${took} ms`);
    assert.equal(seen.length, 1);
  });

  test(`a read stopped while it waits for the body's end, ${kind}, ends at once as stopped`, { timeout: 20_000 }, async (t) => {
    const { disk, seen } = await endless(t);
    const stop = new AbortController();
    let settled = false;
    const reading = readWhole(disk, stop.signal).finally(() => { settled = true; });
    const ended = assert.rejects(reading, /stopped/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false, "it waits for the end");
    const at = Date.now();
    stop.abort(new Error("stopped"));
    await ended;
    assert.ok(Date.now() - at < 300, `${Date.now() - at} ms`);
    assert.equal(seen.length, 1);
  });
}
