// A create that never replaces on an Archil run disk (Parcha-ai/agentrun#3777): Archil's S3 endpoint honours
// `If-None-Match: *` (a live probe: a second conditional PUT answers 412 PreconditionFailed, two at once leave one 200
// and one 412, and a conditional CompleteMultipartUpload over a key that is there answers 412). The seam
// (archil-disk.ts createObject) is tested against a loopback S3 server that answers the same way, never Archil; the
// Workspace (archil.ts writeNew) and saveOnce over the fake disk (fixtures/archil-fake.mjs).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { archilDisk, archilWorkspace } from "../dist/workspace/index.js";
import { saveOnce } from "../dist/save-once.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const DISK = "dsk-0000000000000001";
const ROOT = "agents/acme-0123456789abcdef/runs/r1/work";
const MiB = 1024 * 1024;
const text = (bytes) => Buffer.from(bytes).toString("utf8");

/** A loopback S3 endpoint and control plane for disk DISK, in memory, conditional as Archil's: a PUT or a
 *  CompleteMultipartUpload carrying `If-None-Match: *` over a key that is there answers 412 and changes nothing.
 *  `faults` ("<METHOD> <key>" → handler(request, body, response, objects), true when it answered) stand in for a
 *  connection lost after the gateway committed, or another writer. Every object request is recorded in `seen`. */
async function s3(t) {
  const objects = new Map();
  const uploads = new Map();
  const seen = [];
  const faults = new Map();
  let uploadIds = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url, "http://loopback");
      const xml = (status, value) => { response.writeHead(status, { "content-type": "application/xml" }); response.end(value); };
      if (request.method === "GET" && url.pathname === `/api/disks/${DISK}`) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
      }
      if (!url.pathname.startsWith(`/${DISK}/`)) { response.writeHead(404); return response.end(); }
      const key = url.pathname.slice(DISK.length + 2).split("/").map(decodeURIComponent).join("/");
      const query = Object.fromEntries(url.searchParams);
      seen.push({ method: request.method, key, query, ifNoneMatch: request.headers["if-none-match"], auth: request.headers.authorization, range: request.headers.range, size: body.length });
      const fault = faults.get(`${request.method} ${key}`);
      if (fault && fault(request, body, response, objects)) return;
      const precondition = () => xml(412, "<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>");
      const conditional = request.headers["if-none-match"] === "*";
      if (request.method === "POST" && "uploads" in query) {
        const id = `up-${++uploadIds}`;
        uploads.set(id, { key, parts: new Map() });
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (request.method === "PUT" && query.uploadId !== undefined) {
        uploads.get(query.uploadId).parts.set(Number(query.partNumber), body);
        response.writeHead(200, { etag: `"part-${query.partNumber}"` });
        return response.end();
      }
      if (request.method === "POST" && query.uploadId !== undefined) {
        const upload = uploads.get(query.uploadId);
        if (upload === undefined) return xml(404, "<Error><Code>NoSuchUpload</Code></Error>");
        if (conditional && objects.has(key)) return precondition();
        const numbers = [...body.toString("utf8").matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]));
        objects.set(key, Buffer.concat(numbers.map((n) => upload.parts.get(n))));
        uploads.delete(query.uploadId);
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><ETag>"whole-${numbers.length}"</ETag></CompleteMultipartUploadResult>`);
      }
      if (request.method === "DELETE" && query.uploadId !== undefined) {
        uploads.delete(query.uploadId);
        response.writeHead(204);
        return response.end();
      }
      if (request.method === "PUT") {
        if (conditional && objects.has(key)) return precondition();
        objects.set(key, body);
        response.writeHead(200, { etag: '"one"' });
        return response.end();
      }
      if (request.method === "GET") {
        const bytes = objects.get(key);
        if (bytes === undefined) return xml(404, "<Error><Code>NoSuchKey</Code></Error>");
        const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "") ?? [];
        if (first === undefined) { response.writeHead(200); return response.end(bytes); }
        if (Number(first) >= bytes.length) { response.writeHead(416); return response.end(); }
        const end = Math.min(Number(last), bytes.length - 1);
        response.writeHead(206, { "content-range": `bytes ${first}-${end}/${bytes.length}` });
        return response.end(bytes.subarray(Number(first), end + 1));
      }
      xml(405, "<Error><Code>MethodNotAllowed</Code></Error>");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: async () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
  return { disk, objects, uploads, seen, faults };
}

/** A fault that lets the request through to the store (`commit`: its own bytes, or another writer's) and then drops the
 *  connection before any answer: a gateway that committed and lost its answer. Once. */
const lostAnswer = (commit) => {
  let done = false;
  return (request, body, response, objects) => {
    if (done) return false;
    done = true;
    objects.set(new URL(request.url, "http://loopback").pathname.split("/").slice(2).map(decodeURIComponent).join("/"), commit(body));
    response.socket.destroy();
    return true;
  };
};

test("archil-disk createObject: a conditional PUT (If-None-Match: *) makes the object where nothing is, and answers false where something is, keeping it; a 412 on the first try reads nothing back", async (t) => {
  const { disk, objects, seen } = await s3(t);
  const key = `${ROOT}/c/one.txt`;
  assert.equal(await disk.createObject(key, Buffer.from("google")), true, "made");
  assert.equal(await disk.createObject(key, Buffer.from("github")), false, "held");
  assert.equal(text(objects.get(key)), "google", "the first object kept");
  assert.deepEqual(seen.map((r) => [r.method, r.key, r.ifNoneMatch ?? null]), [["PUT", key, "*"], ["PUT", key, "*"]], "two conditional PUTs, nothing read back");
  assert.ok(seen.every((r) => r.auth === "Bearer loopback-dummy"), "the key as a bearer token");
});

test("archil-disk createObject: above 16 MiB a multipart upload whose complete carries If-None-Match: *; over an object that is there it answers false, keeps it, and aborts the upload", async (t) => {
  const { disk, objects, uploads, seen } = await s3(t);
  const key = `${ROOT}/media/big.bin`;
  const big = Buffer.alloc(16 * MiB + 1, 0x61);
  assert.equal(await disk.createObject(key, big), true, "made on a fresh key");
  assert.ok(Buffer.compare(objects.get(key), big) === 0, "the whole object");
  const complete = seen.filter((r) => r.method === "POST" && r.query.uploadId !== undefined);
  assert.deepEqual(complete.map((r) => r.ifNoneMatch ?? null), ["*"], "the complete is conditional");
  assert.equal(seen.filter((r) => r.method === "PUT" && r.query.uploadId === undefined).length, 0, "no single PUT above 16 MiB");
  seen.length = 0;
  const other = Buffer.alloc(16 * MiB + 1, 0x62);
  assert.equal(await disk.createObject(key, other), false, "held over the object that is there");
  assert.equal(objects.get(key)[0], 0x61, "the object there kept");
  assert.deepEqual(seen.filter((r) => r.method === "POST" && r.query.uploadId !== undefined).map((r) => r.ifNoneMatch ?? null), ["*"]);
  assert.equal(seen.filter((r) => r.method === "DELETE" && r.query.uploadId !== undefined).length, 1, "the upload aborted");
  assert.equal(uploads.size, 0, "no upload left staged");
});

/** A fault for the complete of an upload (not its create): S3 answers it 200 and puts its error in the body, after
 *  whitespace it sent to keep the connection open. `stored`, when given, is what the store holds at the key by then. */
const completeAnswers200WithError = (code, stored) => (request, body, response, objects) => {
  const url = new URL(request.url, "http://loopback");
  if (!url.searchParams.has("uploadId")) return false;
  if (stored !== undefined) objects.set(url.pathname.split("/").slice(2).map(decodeURIComponent).join("/"), stored);
  response.writeHead(200, { "content-type": "application/xml" });
  response.end(`<?xml version="1.0" encoding="UTF-8"?>\n   \n<Error><Code>${code}</Code><Message>The complete failed.</Message></Error>`);
  return true;
};

test("archil-disk createObject: a complete that answers 200 with an <Error> body is not taken as made: read back, made only when the object is these bytes, and a PreconditionFailed body is held", async (t) => {
  const { disk, objects, seen, faults } = await s3(t);
  const big = Buffer.alloc(16 * MiB + 1, 0x61);
  const completes = (key) => seen.filter((r) => r.key === key && r.method === "POST" && r.query.uploadId !== undefined).length;
  const aborts = (key) => seen.filter((r) => r.key === key && r.method === "DELETE" && r.query.uploadId !== undefined).length;
  const reads = (key) => seen.filter((r) => r.key === key && r.method === "GET").map((r) => r.range);

  const failed = `${ROOT}/media/failed.bin`;
  faults.set(`POST ${failed}`, completeAnswers200WithError("InternalError"));
  await assert.rejects(disk.createObject(failed, big), /CompleteMultipartUpload.*InternalError/, "nothing stored: not made");
  assert.equal(objects.has(failed), false, "nothing at the key");
  assert.deepEqual(reads(failed), [`bytes=0-${big.length}`], "the key read back once");
  assert.equal(completes(failed), 1, "the complete tried once");
  assert.equal(aborts(failed), 1, "the upload aborted");

  const held = `${ROOT}/media/held.bin`;
  faults.set(`POST ${held}`, completeAnswers200WithError("PreconditionFailed", Buffer.from("their file")));
  assert.equal(await disk.createObject(held, big), false, "a PreconditionFailed body is held");
  assert.equal(text(objects.get(held)), "their file", "the object there kept");
  assert.deepEqual(reads(held), [], "held without reading back");
  assert.equal(aborts(held), 1, "the upload aborted");

  const landed = `${ROOT}/media/landed.bin`;
  faults.set(`POST ${landed}`, completeAnswers200WithError("InternalError", big));
  assert.equal(await disk.createObject(landed, big), true, "the object is these bytes: made");
  assert.equal(aborts(landed), 0, "a made upload is not aborted");

  const other = `${ROOT}/media/other.bin`;
  faults.set(`POST ${other}`, completeAnswers200WithError("InternalError", Buffer.alloc(16 * MiB + 1, 0x62)));
  await assert.rejects(disk.createObject(other, big), /InternalError/, "another writer's object there: not made");
  assert.equal(objects.get(other)[0], 0x62, "and kept");
  assert.equal(aborts(other), 1, "the upload aborted");
});

/** A fault for the complete of an upload: 200 and the start of its body, then the connection drops, so how the complete
 *  went is never said. `stored`, when given, is what the store holds at the key by then. */
const completeCutOffAfter200 = (stored) => (request, body, response, objects) => {
  const url = new URL(request.url, "http://loopback");
  if (!url.searchParams.has("uploadId")) return false;
  if (stored !== undefined) objects.set(url.pathname.split("/").slice(2).map(decodeURIComponent).join("/"), stored);
  response.writeHead(200, { "content-type": "application/xml", "content-length": "4096" });
  response.write(`<?xml version="1.0" encoding="UTF-8"?>\n   \n`, () => response.socket.destroy());
  return true;
};

test("archil-disk createObject: a complete whose 200 body is cut off is read back: made only when the object is these bytes", async (t) => {
  const { disk, objects, seen, faults } = await s3(t);
  const big = Buffer.alloc(16 * MiB + 1, 0x61);
  const aborts = (key) => seen.filter((r) => r.key === key && r.method === "DELETE" && r.query.uploadId !== undefined).length;
  const cut = `${ROOT}/media/cut.bin`;
  faults.set(`POST ${cut}`, completeCutOffAfter200());
  await assert.rejects(disk.createObject(cut, big), /CompleteMultipartUpload/, "nothing stored: not made");
  assert.equal(objects.has(cut), false);
  assert.equal(aborts(cut), 1, "the upload aborted");
  const landed = `${ROOT}/media/cut-landed.bin`;
  faults.set(`POST ${landed}`, completeCutOffAfter200(big));
  assert.equal(await disk.createObject(landed, big), true, "the object is these bytes: made");
  assert.equal(aborts(landed), 0);
});

test("archil-disk createObject: a try whose answer was lost and a retry that answers 412 reads the object back: its own bytes there is made, another writer's is held", async (t) => {
  const { disk, objects, faults, seen } = await s3(t);
  const mine = `${ROOT}/c/lost.txt`;
  faults.set(`PUT ${mine}`, lostAnswer((body) => body));
  assert.equal(await disk.createObject(mine, Buffer.from("mine")), true, "the first try committed: made, not held");
  assert.equal(text(objects.get(mine)), "mine");
  assert.deepEqual(seen.filter((r) => r.key === mine).map((r) => [r.method, r.ifNoneMatch ?? null, r.range ?? null]), [["PUT", "*", null], ["PUT", "*", null], ["GET", null, "bytes=0-4"]], "two conditional tries, then a read of one byte past its length");
  const theirs = `${ROOT}/c/theirs.txt`;
  faults.set(`PUT ${theirs}`, lostAnswer(() => Buffer.from("their file")));
  assert.equal(await disk.createObject(theirs, Buffer.from("mine")), false, "another writer's object is held");
  assert.equal(text(objects.get(theirs)), "their file", "and kept");
  const longer = `${ROOT}/c/longer.txt`;
  faults.set(`PUT ${longer}`, lostAnswer((body) => Buffer.concat([body, Buffer.from(" and more")])));
  assert.equal(await disk.createObject(longer, Buffer.from("mine")), false, "an object that starts with these bytes but is longer is not this one");
});

/** A fault answering a key's PUTs in turn from `steps`, one per try, the last for every later try: "drop" drops the
 *  connection before any answer, "store+drop" lets the bytes land first, "store+503" lets them land and answers 503,
 *  "redirect" answers 307 elsewhere, a number answers that status. */
const putTries = (steps) => {
  let tries = 0;
  return (request, body, response, objects) => {
    const step = steps[Math.min(tries++, steps.length - 1)];
    if (step === "store+drop" || step === "store+503") objects.set(new URL(request.url, "http://loopback").pathname.split("/").slice(2).map(decodeURIComponent).join("/"), body);
    if (step === "redirect") {
      response.writeHead(307, { location: "http://127.0.0.1:9/elsewhere" });
      response.end();
    } else if (typeof step === "number" || step === "store+503") {
      const status = typeof step === "number" ? step : 503;
      response.writeHead(status, { "content-type": "application/xml" });
      response.end(`<Error><Code>${status === 429 ? "SlowDown" : "ServiceUnavailable"}</Code></Error>`);
    } else response.socket.destroy();
    return true;
  };
};

test("archil-disk createObject: a PUT whose last try fails (a lost connection, a 429 or a 5xx) reads the object back: made when it is these bytes, else the failure", async (t) => {
  const { disk, objects, faults, seen } = await s3(t);
  const triesAt = (key) => seen.filter((r) => r.key === key).map((r) => r.method);

  const landed = `${ROOT}/c/landed.txt`;
  faults.set(`PUT ${landed}`, putTries(["store+drop"]));
  assert.equal(await disk.createObject(landed, Buffer.from("mine")), true, "every try landed and lost its answer: made");
  assert.deepEqual(triesAt(landed), ["PUT", "PUT", "PUT", "GET"], "three tries, then one read back");

  const late = `${ROOT}/c/late.txt`;
  faults.set(`PUT ${late}`, putTries([503, 503, "store+drop"]));
  assert.equal(await disk.createObject(late, Buffer.from("mine")), true, "503 twice, then a try that landed and lost its answer: made");
  assert.equal(text(objects.get(late)), "mine");

  const landed503 = `${ROOT}/c/landed-503.txt`;
  faults.set(`PUT ${landed503}`, putTries([429, "drop", "store+503"]));
  assert.equal(await disk.createObject(landed503, Buffer.from("mine")), true, "a 429, a lost try, then a 503 from a try that landed: made");
  assert.deepEqual(triesAt(landed503), ["PUT", "PUT", "PUT", "GET"], "three tries, then one read back");

  const lost = `${ROOT}/c/lost-nothing.txt`;
  faults.set(`PUT ${lost}`, putTries(["drop"]));
  await assert.rejects(disk.createObject(lost, Buffer.from("mine")), (error) => !/S3CallError/.test(error.name), "nothing landed: the lost connection's failure");
  assert.equal(objects.has(lost), false);
  assert.deepEqual(triesAt(lost), ["PUT", "PUT", "PUT", "GET"], "three tries, then one read back");

  const busy = `${ROOT}/c/busy.txt`;
  faults.set(`PUT ${busy}`, putTries([503]));
  await assert.rejects(disk.createObject(busy, Buffer.from("mine")), /PutObject.*503/, "nothing landed: the 503");
  assert.deepEqual(triesAt(busy), ["PUT", "PUT", "PUT", "GET"], "three tries, then one read back");

  const moved = `${ROOT}/c/moved.txt`;
  faults.set(`PUT ${moved}`, putTries(["redirect"]));
  await assert.rejects(disk.createObject(moved, Buffer.from("mine")), /redirect, which is not followed/);
  assert.deepEqual(triesAt(moved), ["PUT"], "a redirect: one try, never tried again or read back");
});

/** The fake disk's calls of `op` at the workspace's `path`. */
const callsAt = (disk, op, path) => disk.calls.filter((call) => call.op === op && call.key === `${ROOT}/${path}`).length;

test("archil writeNew: makes a file where nothing is, by the disk's create; a file, a folder or a link an exec made at the path is kept, and a folder is seen before any create is sent", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT);
  assert.equal(typeof workspace.writeNew, "function", "an Archil Workspace has a create that never replaces");
  assert.equal(await workspace.writeNew("c/one.txt", "first"), true, "made");
  assert.equal(await workspace.writeNew("c/one.txt", "second"), false, "a file there is kept");
  assert.equal(text(disk.files.get(`${ROOT}/c/one.txt`)), "first");
  assert.equal(callsAt(disk, "putObject", "c/one.txt"), 0, "never a put that could replace");
  await workspace.mkdir("c/folder");
  const before = disk.calls.length;
  assert.equal(await workspace.writeNew("c/folder", "x"), false, "a folder at the path is kept");
  assert.equal(disk.calls.slice(before).filter((call) => call.op === "createObject" || call.op === "putObject").length, 0, "no create or put is sent over a folder");
  assert.equal(disk.dirs.has(`${ROOT}/c/folder`), true);
  disk.links.set(`${ROOT}/c/link.txt`, "/etc/passwd");
  assert.equal(await workspace.writeNew("c/link.txt", "x"), false, "a link at the path is kept, never followed");
  assert.equal(disk.links.get(`${ROOT}/c/link.txt`), "/etc/passwd");
});

test("archil writeNew: a file another writer makes after the check (a command, outside this process) is kept: the create answers false", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT);
  let release;
  disk.hold = new Promise((resolve) => { release = () => { disk.hold = undefined; resolve(); }; });
  const made = workspace.writeNew("c/raced.txt", "mine");
  for (let turn = 0; turn < 500 && callsAt(disk, "createObject", "c/raced.txt") === 0; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callsAt(disk, "createObject", "c/raced.txt"), 1, "the create was sent");
  disk.files.set(`${ROOT}/c/raced.txt`, Buffer.from("theirs"));
  release();
  assert.equal(await made, false);
  assert.equal(text(disk.files.get(`${ROOT}/c/raced.txt`)), "theirs", "the other writer's file kept");
});

test("saveOnce on an Archil run disk goes through writeNew: no check-then-write, a filed result is saved there, and a file landing after its check is held", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, ROOT);
  assert.deepEqual(await saveOnce(workspace, "evidence/fal/a.json", "{}"), { saved: true }, "saved without checkThenWrite: no longer REFUSED");
  assert.deepEqual(await saveOnce(workspace, "media/a.png", "png", { checkThenWrite: true }), { saved: true });
  assert.equal(callsAt(disk, "createObject", "media/a.png"), 1, "made by the create");
  assert.equal(callsAt(disk, "putObject", "media/a.png"), 0, "never by a put");
  // The check passes, then another writer makes the file before the create.
  const raced = new Proxy(workspace, { get: (target, key) => {
    if (key === "stat") return async (path) => { const there = await target.stat(path); if (path === "media/raced.png") disk.files.set(`${ROOT}/media/raced.png`, Buffer.from("theirs")); return there; };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  assert.deepEqual(await saveOnce(raced, "media/raced.png", "mine", { checkThenWrite: true }), { held: "file" });
  assert.equal(text(disk.files.get(`${ROOT}/media/raced.png`)), "theirs", "the file that landed is kept");
});
