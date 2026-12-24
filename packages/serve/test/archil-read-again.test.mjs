// A streamed read of a file on the disk whose connection breaks part way (workspace/archil-disk.ts getRangeStream): it goes
// on from the byte it broke at, only while the object is the same one by its ETag, on a bounded number of tries; so one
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
import { fencedStore, holdSynced, notingStore } from "../dist/workspace/synced-folder.js";

const DISK = "dsk-00000000000000a9";
const ROOT = runKey("acme", "r1");
const PATH = "inputs/data.part01";
const SIZE = 300_000;
const BODY = Buffer.from(Uint8Array.from({ length: SIZE }, (_, i) => (i * 131 + (i >> 11)) & 0xff));
const V1 = '"v1"';

const read = async (disk, signal) => {
  const parts = [];
  for await (const chunk of disk.getRangeStream(`${ROOT}/${PATH}`, `bytes=0-${SIZE - 1}`, signal)) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};

/** A gateway over HTTP/1. `answer(n, { first, response, seen })` answers the n-th read of the file, from 1. */
async function gateway(t, answer) {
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
  return { seen, disk: archilDisk({ disk: DISK, region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` }) };
}

/** The file from `first`, as a 206 with `etag` (null: none); with `cut`, `cut` bytes of it and then the socket closed. */
function part(response, first, { etag = V1, cut, body = BODY } = {}) {
  response.writeHead(206, { "content-range": `bytes ${first}-${SIZE - 1}/${SIZE}`, "content-length": SIZE - first, ...(etag === null ? {} : { etag }) });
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

test("two versions of a file are never joined: refused by the gateway (412), or answered with another ETag or none", async (t) => {
  const other = Buffer.alloc(SIZE, 7);
  for (const [name, second, words] of [
    ["412", (response) => { response.writeHead(412); response.end(); }, /changed while it was being read/],
    ["another ETag", (response, first) => part(response, first, { etag: '"v2"', body: other }), /changed while it was being read/],
    ["another ETag, whole", (response) => { response.writeHead(200, { "content-length": SIZE, etag: '"v2"' }); response.end(other); }, /changed while it was being read/],
    ["no ETag", (response, first) => part(response, first, { etag: null, body: other }), /gave no version of the file/],
    ["now shorter", (response) => { response.writeHead(416); response.end(); }, /changed while it was being read/],
  ]) {
    const { disk, seen } = await gateway(t, (n, { first, response }) => (n % 2 === 1 ? part(response, first, { cut: 100_000 }) : second(response, first)));
    const got = [];
    await assert.rejects(async () => {
      for await (const chunk of disk.getRangeStream(`${ROOT}/${PATH}`, `bytes=0-${SIZE - 1}`)) got.push(Buffer.from(chunk));
    }, { name: "ReadBroke" }, name);
    assert.ok(Buffer.concat(got).equals(BODY.subarray(0, 100_000)), `${name}: only the first version's bytes were handed on`);
    assert.equal(seen.length, 2, name);
    assert.match(await said(disk), words, name);
  }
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

test("a stopped run ends the read at once, in a pause between tries and while it waits for a reply, through every store a claim wraps", async (t) => {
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
